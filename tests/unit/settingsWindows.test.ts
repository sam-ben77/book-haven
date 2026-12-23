// @vitest-environment node
import { lstatSync, readFileSync, type Stats } from 'node:fs'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SettingsStore } from '../../src/main/services/settings'

vi.mock('node:path', async (importOriginal) => {
  const { win32 } = await importOriginal<typeof import('node:path')>()
  return { ...win32, default: win32 }
})
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  lstatSync: vi.fn(),
  readFileSync: vi.fn()
}))

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
beforeEach(() => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
  vi.mocked(lstatSync).mockReturnValue({ isFile: () => true, size: 100 } as Stats)
})
afterEach(() => Object.defineProperty(process, 'platform', platform))

it.each([
  ['D:\\Books', true],
  ['\\\\server\\share\\Books', true],
  ['\\Books', false],
  ['\\\\?\\D:\\Books', false],
  ['\\\\.\\D:\\Books', false],
  ['D:Books', false]
])(
  'decides whether the saved Windows folder %s is independent of the current drive (%s)',
  (path, accepted) => {
    vi.mocked(readFileSync).mockReturnValue(Buffer.from(JSON.stringify({ downloadDirectory: path })))
    expect(new SettingsStore('C:\\Data').get().downloadDirectory).toBe(accepted ? path : 'C:\\Data\\books')
  }
)
