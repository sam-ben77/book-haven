// @vitest-environment node
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
  type FileHandle
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  fetchSetupInventory,
  fetchSetupManifest,
  readSetupFile,
  setupManifestOriginalUrl
} from '../../src/main/services/setupFetch'
import { clearFaults, failOnce, interceptOnce } from './helpers/fsFaults'

vi.mock('node:fs/promises', async (importOriginal) =>
  (await import('./helpers/fsFaults')).withFaults(await importOriginal<typeof import('node:fs/promises')>())
)
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, constants: { ...fs.constants } }
})

const SOURCE = 'https://annas-archive.gl/dyn/small_file/torrents/external/group/test.torrent'
const REPLAY = `https://web.archive.org/web/20261210000000id_/${SOURCE}`
const INFO = `d4:name4:test6:lengthi3e12:piece lengthi16e6:pieces20:${'x'.repeat(20)}e`
const HASH = createHash('sha1').update(INFO).digest('hex')
const MANIFEST = `d4:info${INFO}e`
const INVENTORY = JSON.stringify([
  { btih: HASH, display_name: 'test.torrent', group_name: 'group', is_metadata: false, data_size: 3 }
])
const signal = new AbortController().signal
const fetchMock = vi.fn<typeof fetch>()
const named = (expected: string) => (path: string) => basename(path) === expected
let directory: string
let target: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'bh-setup-failures-'))
  target = join(directory, `${HASH}.torrent`)
  fetchMock.mockReset().mockRejectedValue(new Error('Unexpected test request'))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  expect(clearFaults()).toBe(0)
  await rm(directory, { recursive: true, force: true })
})

const manifest = (caller = signal, onProgress?: () => void, source = REPLAY): Promise<string> =>
  fetchSetupManifest(HASH, directory, caller, onProgress, source)

describe('setup responses', () => {
  it('does not accept an overlong manifest URL', () => {
    expect(setupManifestOriginalUrl(SOURCE)).toBe(SOURCE)
    expect(setupManifestOriginalUrl(SOURCE.replace('test', 'a'.repeat(2048)))).toBeUndefined()
  })

  it('discards a response from an unexpected URL even if its body cannot be cancelled', async () => {
    const cancel = vi.fn(() => {
      throw new Error('cancel failed')
    })
    const response = new Response(new ReadableStream({ cancel }))
    Object.defineProperty(response, 'url', { value: SOURCE })
    fetchMock.mockResolvedValueOnce(response)
    await expect(manifest()).rejects.toThrow('Unexpected setup download URL')
    expect(cancel).toHaveBeenCalledOnce()
    expect(await readdir(directory)).toEqual([])
  })

  it('discards a response that arrives after cancellation', async () => {
    const control = new AbortController()
    const reason = new Error('cancelled')
    const cancel = vi.fn()
    fetchMock.mockImplementationOnce(async () => {
      control.abort(reason)
      return new Response(new ReadableStream({ cancel }))
    })
    await expect(manifest(control.signal)).rejects.toBe(reason)
    expect(cancel).toHaveBeenCalledOnce()
  })

  it.each([
    [
      'a redirect without a location',
      new Response(null, { status: 302 }),
      'Unapproved setup download redirect'
    ],
    ['no body', new Response(null), 'Missing or partial'],
    [
      'a content range',
      new Response('x', { headers: { 'content-range': 'bytes 0-0/9' } }),
      'Missing or partial'
    ],
    ['a malformed length', new Response('x', { headers: { 'content-length': '1e3' } }), 'invalid length']
  ])('rejects %s', async (_label, response, message) => {
    fetchMock.mockResolvedValueOnce(response)
    await expect(manifest()).rejects.toThrow(message)
    expect(await readdir(directory)).toEqual([])
  })

  it('switches to the archive when the live manifest does not answer in time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let started!: () => void
    const requested = new Promise<void>((resolve) => {
      started = resolve
    })
    fetchMock
      .mockImplementationOnce((_url, options) => {
        const live = options!.signal!
        started()
        return new Promise((_resolve, reject) => {
          live.addEventListener('abort', () => reject(live.reason), { once: true })
        })
      })
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
    const done = expect(manifest(signal, undefined, SOURCE)).rejects.toMatchObject({
      message: expect.stringContaining('Could not download the verified torrent manifest.'),
      cause: {
        errors: [
          { name: 'TimeoutError' },
          { message: 'Setup download failed (HTTP 404).' },
          { message: 'Unexpected test request' }
        ]
      }
    })
    await requested
    await vi.advanceTimersByTimeAsync(25_000)
    await done
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      SOURCE,
      REPLAY,
      `https://itorrents.net/torrent/${HASH.toUpperCase()}.torrent`
    ])
  })

  it.each([
    ['closed early', 'unknown error'],
    [new TypeError('fetch failed'), 'could not be reached'],
    [new Error('Odd failure.'), 'Odd failure']
  ])('describes the live inventory failure %s', async (reason, text) => {
    fetchMock.mockRejectedValueOnce(reason).mockResolvedValue(new Response(null, { status: 404 }))
    const failure = fetchSetupInventory(directory, signal)
    await expect(failure).rejects.toThrow(`Live: ${text}.`)
    await expect(failure).rejects.toThrow('Wayback snapshot: HTTP 404.')
    await expect(failure).rejects.toThrow('Project Gutenberg books do not need this inventory.')
  })

  it('ignores a progress listener that fails', async () => {
    const onProgress = vi.fn(() => {
      throw new Error('listener failed')
    })
    fetchMock.mockResolvedValue(new Response(null, { status: 404 }))
    await expect(fetchSetupInventory(directory, signal, onProgress)).rejects.toThrow('HTTP 404')
    expect(onProgress.mock.calls).toEqual([
      [0, null],
      [0, null],
      [0, null]
    ])
    fetchMock.mockResolvedValueOnce(new Response(MANIFEST))
    await expect(manifest(signal, onProgress)).resolves.toBe(target)
    expect(onProgress).toHaveBeenCalledTimes(4)
  })
})

describe('setup cache files', () => {
  const read = (path = target): Promise<Buffer | undefined> => readSetupFile(path, 1000, signal)
  const patchHandle = (change: (handle: FileHandle) => void): void =>
    interceptOnce('open', named(basename(target)), async (original) => {
      const handle = (await original()) as FileHandle
      change(handle)
      return handle
    })

  it('reads a regular file, also where the platform lacks the no-follow flags', async () => {
    await writeFile(target, MANIFEST)
    expect(await read(join(directory, 'missing'))).toBeUndefined()
    expect(String(await read())).toBe(MANIFEST)
    const flags = constants as { O_NOFOLLOW?: number; O_NONBLOCK?: number }
    const saved = { ...flags }
    Object.assign(flags, { O_NOFOLLOW: undefined, O_NONBLOCK: undefined })
    try {
      expect(String(await read())).toBe(MANIFEST)
    } finally {
      Object.assign(flags, saved)
    }
  })

  it('rejects empty, oversized and non-regular files and passes on lookup errors', async () => {
    await writeFile(target, '')
    await expect(read()).rejects.toThrow('Invalid setup cache file')
    await writeFile(target, 'x'.repeat(1001))
    await expect(read()).rejects.toThrow('Invalid setup cache file')
    await expect(read(directory)).rejects.toThrow('Invalid setup cache file')
    failOnce('lstat', named(basename(target)), 'EACCES')
    await expect(read()).rejects.toHaveProperty('code', 'EACCES')
  })

  it('detects a file that changes before, during or after reading', async () => {
    const changed = 'Setup cache file changed'
    await writeFile(target, MANIFEST)
    interceptOnce('open', named(basename(target)), async (original) => {
      await appendFile(target, 'x')
      return original()
    })
    await expect(read()).rejects.toThrow(changed)
    patchHandle((handle) => {
      handle.read = (async () => ({ bytesRead: 0 })) as unknown as FileHandle['read']
    })
    await expect(read()).rejects.toThrow(changed)
    patchHandle((handle) => {
      const original = handle.read.bind(handle) as (...args: unknown[]) => Promise<unknown>
      handle.read = (async (...args: unknown[]) => {
        const result = await original(...args)
        await appendFile(target, 'x')
        return result
      }) as unknown as FileHandle['read']
    })
    await expect(read()).rejects.toThrow(changed)
  })

  it('does not use a linked cache folder', async () => {
    const link = join(directory, 'link')
    await mkdir(join(directory, 'real'))
    await symlink(join(directory, 'real'), link, 'junction')
    await expect(fetchSetupManifest(HASH, link, signal, undefined, SOURCE)).rejects.toThrow(
      'not a regular directory'
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('fails when the staged download disappears', async () => {
    fetchMock.mockResolvedValueOnce(new Response(MANIFEST))
    failOnce('lstat', named('download'), 'ENOENT')
    await expect(manifest()).rejects.toThrow('staged setup download is missing')
    expect(await readdir(directory)).toEqual([])
  })

  it('does not replace a live inventory path that is a folder or cannot be checked', async () => {
    const live = join(directory, 'torrents.live.json')
    await mkdir(live)
    const failure = async (): Promise<string> => {
      fetchMock
        .mockResolvedValueOnce(new Response(INVENTORY))
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
      const error: unknown = await fetchSetupInventory(directory, signal).catch((reason: unknown) => reason)
      return (error as Error).message
    }
    expect(await failure()).toContain('Live: Invalid setup cache file type.')
    failOnce('lstat', named('torrents.live.json'), 'EACCES')
    expect(await failure()).toContain('Live: EACCES')
    expect(await readdir(directory)).toEqual(['torrents.live.json'])
    expect(await readdir(live)).toEqual([])
  })

  it('reports publication failures without falling back', async () => {
    const responses = async (): Promise<Response> => new Response(MANIFEST)
    fetchMock.mockImplementation(responses)
    failOnce('link', named('download'), 'EPERM')
    await expect(manifest(signal, undefined, SOURCE)).rejects.toHaveProperty('code', 'EPERM')
    failOnce('link', named('download'), 'EEXIST')
    await expect(manifest(signal, undefined, SOURCE)).rejects.toThrow('changed during publication')
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([SOURCE, SOURCE])
    expect(await readdir(directory)).toEqual([])
  })

  it('starts a new download while a cancelled one is still cleaning up', async () => {
    fetchMock.mockImplementation(async () => new Response(MANIFEST))
    const control = new AbortController()
    const reason = new Error('cancelled')
    let second: Promise<string> | undefined
    const first = manifest(control.signal, () => {
      control.abort(reason)
      second = manifest()
    })
    await expect(first).rejects.toBe(reason)
    await expect(second).resolves.toBe(target)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(await readFile(target, 'utf8')).toBe(MANIFEST)
  })
})
