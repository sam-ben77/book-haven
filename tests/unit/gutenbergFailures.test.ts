// @vitest-environment node
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RetryableTransferError } from '../../src/main/services/bookTransfer'
import { downloadGutenbergBook, type GutenbergOptions } from '../../src/main/services/gutenbergDownload'
import { clearFaults, failOnce, interceptOnce } from './helpers/fsFaults'
import { storedZip } from './helpers/transferFixtures'

vi.mock('node:fs/promises', async (importOriginal) =>
  (await import('./helpers/fsFaults')).withFaults(await importOriginal<typeof import('node:fs/promises')>())
)

const epub = storedZip([
  ['mimetype-notes.txt', 'ignored'],
  ['mimetype', 'application/epub+zip']
])
const signal = new AbortController().signal
const inStage = (path: string): boolean => basename(path).startsWith('.gutenberg-')
const reply = (body: BodyInit | null, init?: ResponseInit) => async (): Promise<Response> =>
  new Response(body, init)
const epubReply = async (): Promise<Response> => new Response(new Uint8Array(epub))
let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bh-gutenberg-failures-'))
})
afterEach(async () => {
  vi.restoreAllMocks()
  expect(clearFaults()).toBe(0)
  await rm(dir, { recursive: true, force: true })
})

const get = (
  request: typeof fetch,
  options: GutenbergOptions = {},
  caller = signal
): ReturnType<typeof downloadGutenbergBook> =>
  downloadGutenbergBook('84', dir, 'pg84.epub', caller, { fetch: request, intervalMs: 0, ...options })

async function failure(request: typeof fetch): Promise<unknown> {
  const error: unknown = await get(request).catch((reason: unknown) => reason)
  expect(await readdir(dir)).toEqual([])
  return error
}

describe('Project Gutenberg server responses', () => {
  it('lets the queue retry when the server cannot be reached', async () => {
    const cause = new TypeError('fetch failed')
    const error = await failure(() => Promise.reject(cause))
    expect(error).toBeInstanceOf(RetryableTransferError)
    expect(error).toMatchObject({ message: expect.stringContaining('Could not reach'), cause })
  })

  it('does not retry a refusal and ignores a failure while discarding its body', async () => {
    const cancel = vi.fn(() => {
      throw new Error('cancel failed')
    })
    const error = await failure(reply(new ReadableStream({ cancel }), { status: 403 }))
    expect(error).not.toBeInstanceOf(RetryableTransferError)
    expect(error).toHaveProperty('message', expect.stringContaining('HTTP 403'))
    expect(cancel).toHaveBeenCalledOnce()
  })

  it.each([
    ['no body', null, {}],
    ['a negative length', 'x', { 'content-length': '-1' }],
    ['an invalid length', 'x', { 'content-length': 'many' }],
    ['an excessive length', 'x', { 'content-length': String(1024 ** 3 + 1) }]
  ])('rejects a response with %s', async (_label, body, headers) => {
    expect(await failure(reply(body, { headers: headers as Record<string, string> }))).toHaveProperty(
      'message',
      'Project Gutenberg sent a missing or oversized file.'
    )
  })

  it('stops a stream that exceeds the size limit', async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(1024 ** 3 + 1))
        controller.close()
      }
    })
    const error = await failure(reply(body))
    expect(error).toHaveProperty('message', 'The EPUB file exceeds the size limit.')
    expect(error).not.toBeInstanceOf(RetryableTransferError)
  })

  it('lets the queue retry an interrupted connection', async () => {
    const cause = new Error('socket closed')
    const body = new ReadableStream({
      pull(controller) {
        controller.error(cause)
      }
    })
    const error = await failure(reply(body))
    expect(error).toBeInstanceOf(RetryableTransferError)
    expect(error).toMatchObject({ message: expect.stringContaining('interrupted'), cause })
  })
})

describe('Project Gutenberg local files', () => {
  it('passes on local disk errors without a retry', async () => {
    const error = await failure(async () => {
      for (const name of await readdir(dir)) await rm(join(dir, name), { recursive: true })
      return epubReply()
    })
    expect(error).toHaveProperty('syscall', 'open')
    expect(error).not.toBeInstanceOf(RetryableTransferError)
  })

  it('requires free space for the download', async () => {
    interceptOnce(
      'statfs',
      (path) => path === dir,
      () => ({ bavail: 1n, bsize: 4096n })
    )
    expect(await failure(epubReply)).toHaveProperty('message', expect.stringContaining('free space'))
  })

  it('does not download through a linked folder', async () => {
    const link = join(dir, 'link')
    await mkdir(join(dir, 'target'))
    await symlink(join(dir, 'target'), link, 'junction')
    const request = vi.fn<typeof fetch>()
    await expect(downloadGutenbergBook('84', link, 'pg84.epub', signal, { fetch: request })).rejects.toThrow(
      'not a regular directory'
    )
    expect(request).not.toHaveBeenCalled()
  })

  it('keeps an existing file that is not a valid book and passes on lookup errors', async () => {
    const request = vi.fn<typeof fetch>()
    const path = join(dir, 'pg84.epub')
    await writeFile(path, '')
    await expect(get(request)).rejects.toThrow('unexpected size or type')
    failOnce('lstat', (name) => name === path, 'EACCES')
    await expect(get(request)).rejects.toHaveProperty('code', 'EACCES')
    expect(await readFile(path, 'utf8')).toBe('')
    expect(request).not.toHaveBeenCalled()
  })

  it('ignores a leftover temporary folder after a successful download', async () => {
    failOnce('rm', inStage, 'EBUSY')
    await expect(get(epubReply)).resolves.toMatchObject({ size: epub.length })
    expect(await readFile(join(dir, 'pg84.epub'))).toEqual(epub)
    expect((await readdir(dir)).filter(inStage)).toHaveLength(1)
  })
})

describe('Project Gutenberg request timing', () => {
  it('makes a download that exceeds its deadline retryable', async () => {
    const deadline = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
    const error = await failure(async () => {
      deadline.abort()
      throw new Error('aborted')
    })
    expect(timeout).toHaveBeenCalledExactlyOnceWith(15 * 60_000)
    expect(error).toEqual(new RetryableTransferError('The transfer timed out.'))
    expect(error).toBeInstanceOf(RetryableTransferError)
  })

  it('waits between requests and can be cancelled meanwhile', async () => {
    const times: number[] = []
    const missing: typeof fetch = async () => {
      times.push(performance.now())
      return new Response(null, { status: 404 })
    }
    await expect(get(missing, { intervalMs: 40 })).rejects.toThrow('no EPUB')
    expect(times[1] - times[0]).toBeGreaterThan(30)

    const control = new AbortController()
    const reason = new Error('paused')
    // A fixed later time ends the wait left by the earlier requests, so only the default interval remains.
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000)
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      setImmediate(() => control.abort(reason))
      return new Response(null, { status: 404 })
    })
    await expect(downloadGutenbergBook('84', dir, 'pg84.epub', control.signal)).rejects.toBe(reason)
    expect(request).toHaveBeenCalledOnce()
  })
})
