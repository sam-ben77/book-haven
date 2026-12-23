// @vitest-environment node
import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  aria2Executable,
  aria2StartupError,
  checkAria2,
  setBundledAria2Directory
} from '../../src/main/services/aria2'
import {
  parseTorrentProgress,
  RetryableTransferError,
  runAriaTorrent,
  type TorrentRunOptions,
  type TransferRates
} from '../../src/main/services/bookTransfer'
import { errno } from './helpers/fsFaults'

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: vi.fn()
}))

class FakeOutput extends EventEmitter {
  setEncoding(): this {
    return this
  }
}
class FakeChild extends EventEmitter {
  readonly stdout = new FakeOutput()
  readonly kill = vi.fn()
}

let child: FakeChild
const caller = (): AbortController => new AbortController()

function start(
  signal: AbortSignal,
  options?: TorrentRunOptions,
  localOnly?: boolean,
  rates?: TransferRates
): Promise<void> {
  return runAriaTorrent('source.torrent', 'stage', 3, signal, localOnly, rates, options)
}
const lastArguments = (): readonly string[] => vi.mocked(spawn).mock.lastCall![1]

beforeEach(() => {
  child = new FakeChild()
  vi.mocked(spawn)
    .mockReset()
    .mockImplementation(() => child as unknown as ChildProcess)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  setBundledAria2Directory(undefined)
})

describe('aria2 executable checks', () => {
  it('selects the Windows executable name on Windows', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    try {
      setBundledAria2Directory('resources')
      expect(aria2Executable()).toBe(join('resources', 'aria2c.exe'))
    } finally {
      Object.defineProperty(process, 'platform', platform)
    }
  })

  it('does not suggest an installation when an existing executable fails to start', () => {
    expect(aria2StartupError(errno('EACCES'))).toBe('Could not run aria2c.')
  })

  it('rejects a program that is not aria2 and a path that cannot be executed', async () => {
    expect(await checkAria2(process.execPath)).toEqual({
      available: false,
      error: 'Unexpected aria2 version output.'
    })
    expect(await checkAria2(tmpdir())).toEqual({ available: false, error: 'Could not run aria2c.' })
  })
})

describe('torrent progress lines', () => {
  it('converts aria2 units to bytes', () => {
    expect(parseTorrentProgress('[#2089b0 512B/1.5KiB(33%) CN:1]')).toEqual({
      bytes: 512,
      totalBytes: 1536,
      percent: 33
    })
  })

  it.each([
    'Download Results:',
    '[#2089b0 0B/0B(0%)]',
    '[#2089b0 2KiB/1KiB(100%)]',
    '[#2089b0 1KiB/1KiB(101%)]',
    '[#2089b0 9999999TiB/9999999TiB(100%)]',
    '[#2089b0 1KiB/9999999TiB(1%)]'
  ])('ignores the unusable line %s', (line) => {
    expect(parseTorrentProgress(line)).toBeUndefined()
  })
})

describe('aria2 transfer process', () => {
  it('passes rate limits, resume and progress options to aria2', async () => {
    const done = start(caller().signal, { resume: true, onProgress: vi.fn() }, false, {
      downloadKiBps: 2,
      uploadKiBps: 3
    })
    child.emit('close', 0)
    await expect(done).resolves.toBeUndefined()
    expect(lastArguments()).toEqual(
      expect.arrayContaining([
        '--follow-metalink=false',
        '--check-integrity=true',
        '--summary-interval=1',
        '--max-download-limit=2048',
        '--max-upload-limit=3072',
        '--enable-dht=true',
        '--select-file=3'
      ])
    )
    expect(vi.mocked(spawn).mock.lastCall![2]).toMatchObject({ stdio: ['ignore', 'pipe', 'ignore'] })
  })

  it('leaves optional features off and stays on loopback in local mode', async () => {
    setBundledAria2Directory('resources')
    const done = start(caller().signal, {}, true)
    child.emit('close', 0)
    await done
    const args = lastArguments()
    expect(args).toEqual(expect.arrayContaining(['--enable-dht=false', '--interface=127.0.0.1']))
    expect(args.filter((arg) => /metalink|integrity|summary|-limit=/.test(arg))).toEqual([])
    expect(vi.mocked(spawn).mock.lastCall![2]).toMatchObject({ stdio: ['ignore', 'ignore', 'ignore'] })
  })

  it('reports the newest complete progress line at most twice a second', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const onProgress = vi.fn()
    const done = start(caller().signal, { onProgress })
    child.stdout.emit('data', '[#a 1B/10B(10%)]\r[#a 2B/10B(20%)]\rno progress\r[#a 3B/')
    child.stdout.emit('data', '10B(30%)]\r')
    expect(onProgress.mock.calls).toEqual([[{ bytes: 2, totalBytes: 10, percent: 20 }]])
    vi.advanceTimersByTime(500)
    child.stdout.emit('data', '[#a 4B/')
    child.stdout.emit('data', '10B(40%)]\n')
    expect(onProgress).toHaveBeenLastCalledWith({ bytes: 4, totalBytes: 10, percent: 40 })
    expect(onProgress).toHaveBeenCalledTimes(2)
    child.emit('close', 0)
    await done
  })

  it('stops aria2 on cancellation and kills it only when it does not exit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const control = caller()
    const reason = new Error('paused')
    const done = expect(start(control.signal, { longTransfer: true })).rejects.toBe(reason)
    control.abort(reason)
    expect(child.kill.mock.calls).toEqual([[]])
    vi.advanceTimersByTime(5000)
    expect(child.kill.mock.calls).toEqual([[], ['SIGKILL']])
    child.emit('close', null)
    await done
  })

  it('does not kill a process that exits in time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const control = caller()
    const done = expect(start(control.signal)).rejects.toHaveProperty('name', 'AbortError')
    control.abort()
    child.emit('close', 7)
    await done
    vi.advanceTimersByTime(60_000)
    expect(child.kill.mock.calls).toEqual([[]])
  })

  it('makes a transfer that exceeds its deadline retryable', async () => {
    const deadline = caller()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
    const done = start(caller().signal)
    const rejected = expect(done).rejects.toEqual(new RetryableTransferError('The transfer timed out.'))
    expect(timeout).toHaveBeenCalledExactlyOnceWith(30 * 60_000)
    deadline.abort()
    expect(child.kill).toHaveBeenCalledOnce()
    child.emit('close', null)
    await rejected
    await expect(done).rejects.toBeInstanceOf(RetryableTransferError)
  })

  it('sets no deadline for a long transfer', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    const done = start(caller().signal, { longTransfer: true })
    child.emit('close', 0)
    await done
    expect(timeout).not.toHaveBeenCalled()
  })

  it('explains a missing executable instead of its exit code', async () => {
    const done = start(caller().signal)
    child.emit('error', errno('ENOENT'))
    child.emit('close', -2)
    await expect(done).rejects.toThrow('Install aria2c')
  })

  it.each([
    [2, true],
    [5, true],
    [6, true],
    [19, true],
    [1, false],
    [null, false]
  ])('classifies exit code %s (retryable: %s)', async (code, retryable) => {
    const done = start(caller().signal)
    child.emit('close', code)
    const error: unknown = await done.catch((reason: unknown) => reason)
    expect(error).toHaveProperty('message', expect.stringContaining(`exit ${code ?? 'unknown'}`))
    expect(error instanceof RetryableTransferError).toBe(retryable)
  })

  it('does not start aria2 for a cancelled caller', () => {
    expect(() => start(AbortSignal.abort())).toThrow()
    expect(spawn).not.toHaveBeenCalled()
  })
})
