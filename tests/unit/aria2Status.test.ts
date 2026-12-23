import { execFile } from 'node:child_process'
import { beforeEach, expect, it, vi } from 'vitest'
import { checkAria2 } from '../../src/main/services/aria2'
import { errno } from './helpers/fsFaults'

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: vi.fn()
}))

type Callback = (error: Error | null, result?: { stdout: string; stderr: string }) => void

function printVersion(stdout: string): void {
  vi.mocked(execFile).mockImplementation(((
    _file: string,
    _args: string[],
    _options: object,
    done: Callback
  ) => done(null, { stdout, stderr: '' })) as unknown as typeof execFile)
}

beforeEach(() => {
  vi.mocked(execFile).mockReset()
})

it('reads the version and the BitTorrent feature from the aria2 output', async () => {
  printVersion('aria2 version 1.37.0\nEnabled Features: Async DNS, BitTorrent, HTTPS\n')
  expect(await checkAria2('aria2c')).toEqual({ available: true, version: '1.37.0', bittorrent: true })
  expect(vi.mocked(execFile).mock.lastCall?.slice(0, 2)).toEqual(['aria2c', ['--version']])
})

it('reports an aria2 build without BitTorrent support', async () => {
  printVersion('aria2 version 1.37.0\nEnabled Features: Async DNS, HTTPS\n')
  expect(await checkAria2('aria2c')).toEqual({ available: true, version: '1.37.0', bittorrent: false })
})

it('reports an aria2 file that cannot be executed', async () => {
  vi.mocked(execFile).mockImplementation(((
    _file: string,
    _args: string[],
    _options: object,
    done: Callback
  ) => done(errno('EACCES'))) as unknown as typeof execFile)
  expect(await checkAria2('aria2c')).toEqual({ available: false, error: 'Could not run aria2c.' })
})
