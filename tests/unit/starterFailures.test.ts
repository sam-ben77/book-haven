// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { DuckDBInstance } from '@duckdb/node-api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openCatalog } from '../../src/main/services/catalog'
import { importStarterInput, STARTER_INPUTS, type StarterInput } from '../../src/main/services/starter'
import {
  downloadFixedStarterInput,
  type StarterDownloadProgress
} from '../../src/main/services/starterDownload'
import { starterInput } from '../../src/main/services/starterInputs'
import { clearFaults, failOnce, interceptOnce } from './helpers/fsFaults'

vi.mock('node:fs/promises', async (importOriginal) =>
  (await import('./helpers/fsFaults')).withFaults(await importOriginal<typeof import('node:fs/promises')>())
)
vi.mock('../../src/main/services/starterInputs', async (importOriginal) => {
  const inputs = await importOriginal<typeof import('../../src/main/services/starterInputs')>()
  return { ...inputs, starterInput: vi.fn(inputs.starterInput) }
})

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')
const catalogBytes = gzipSync('Text#,Type,Title,Authors,Language\n7,Text,Sample,Ada,en\n')
const payload = Buffer.from('synthetic payload')
const gutenberg = STARTER_INPUTS[0]
const pinned: StarterInput = { ...STARTER_INPUTS[1], sha256: sha256(payload) }
const signal = new AbortController().signal
const fetchMock = vi.fn<typeof fetch>()
const named = (expected: string) => (path: string) => basename(path) === expected
const wrap = (bytes: Buffer, headers?: HeadersInit): Response =>
  new Response(new Uint8Array(bytes), { headers })
const redirect = (location?: string): Response =>
  new Response(null, { status: 302, headers: location ? { location } : {} })
let directory: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'bh-starter-failures-'))
  fetchMock.mockReset().mockRejectedValue(new Error('Unexpected test request'))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  expect(clearFaults()).toBe(0)
  await rm(directory, { recursive: true, force: true })
})

const download = (
  input: StarterInput,
  onProgress?: StarterDownloadProgress,
  caller = signal
): Promise<string> => downloadFixedStarterInput(input, directory, caller, onProgress)

describe('starter download responses', () => {
  it.each([
    ['https://gutenberg.org/cache/epub/feeds/pg_catalog.csv.gz', gutenberg, catalogBytes],
    [`${pinned.url}?download=true`, pinned, payload],
    ['https://cdn-lfs.hf.co/signed?key=stub', pinned, payload],
    ['https://cdn-lfs-us-1.hf.co/signed?key=stub', pinned, payload],
    ['https://cdn-lfs-eu-1.hf.co/signed?key=stub', pinned, payload],
    ['https://us.gcp.cdn.hf.co/signed?key=stub', pinned, payload]
  ])('follows the approved redirect to %s', async (location, input, bytes) => {
    fetchMock.mockResolvedValueOnce(redirect(location)).mockResolvedValueOnce(wrap(bytes))
    expect(await readFile(await download(input))).toEqual(bytes)
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([input.url, location])
  })

  it.each([
    ['https://www.gutenberg.org/other.csv.gz', gutenberg],
    [`${gutenberg.url}?mirror=1`, gutenberg],
    ['https://example.invalid/cache/epub/feeds/pg_catalog.csv.gz', gutenberg],
    ['https://huggingface.co/other.parquet', pinned],
    ['https://cdn-lfs.hf.co:444/file', pinned],
    ['https://cdn-lfs-us-1.hf.co.example.net/file', pinned],
    ['https://cdn-lfs-us-1-other.hf.co/file', pinned],
    ['https://us.gcp.cdn.hf.co.example.net/file', pinned],
    ['https://cdn-lfs.hf.co/file#part', pinned]
  ])('rejects the redirect to %s', async (location, input) => {
    fetchMock.mockResolvedValueOnce(redirect(location))
    await expect(download(input)).rejects.toThrow('Unapproved starter download redirect')
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(await readdir(directory)).toEqual([])
  })

  it('bounds redirects and rejects error responses', async () => {
    fetchMock.mockImplementation(async () => redirect(pinned.url))
    await expect(download(pinned)).rejects.toThrow('Too many starter download redirects')
    expect(fetchMock).toHaveBeenCalledTimes(6)
    fetchMock.mockResolvedValueOnce(redirect())
    await expect(download(pinned)).rejects.toThrow('no location')
    fetchMock.mockResolvedValueOnce(new Response('busy', { status: 503 }))
    await expect(download(pinned)).rejects.toThrow('HTTP 503')
  })

  it('discards a response from another URL or after cancellation', async () => {
    const cancel = vi.fn()
    const response = (): Response => new Response(new ReadableStream({ cancel }))
    fetchMock.mockResolvedValueOnce(
      Object.defineProperty(response(), 'url', { value: 'https://example.invalid/' })
    )
    await expect(download(pinned)).rejects.toThrow('Unexpected starter download URL')
    const control = new AbortController()
    const reason = new Error('cancelled')
    fetchMock.mockImplementationOnce(async () => {
      control.abort(reason)
      return response()
    })
    await expect(download(pinned, undefined, control.signal)).rejects.toBe(reason)
    expect(cancel).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['many', 'invalid or excessive length'],
    ['0', 'invalid or excessive length'],
    [String(payload.length - 1), 'exceeds its size limit or declared length'],
    [String(payload.length + 1), 'Empty or truncated']
  ])('rejects a body with the declared length %s', async (length, message) => {
    fetchMock.mockResolvedValueOnce(wrap(payload, { 'content-length': length }))
    await expect(download(pinned)).rejects.toThrow(message)
    expect(await readdir(directory)).toEqual([])
  })

  it('does not publish a Gutenberg response that is not gzip', async () => {
    fetchMock.mockResolvedValueOnce(wrap(Buffer.from('<html></html>')))
    await expect(download(gutenberg)).rejects.toThrow('not a gzip catalog')
    expect(await readdir(directory)).toEqual([])
  })

  it('reports intermediate progress at intervals and ignores a failing listener', async () => {
    let time = 0
    vi.spyOn(Date, 'now').mockImplementation(() => (time += 200))
    const body = new ReadableStream({
      start(controller) {
        for (const byte of payload) controller.enqueue(Uint8Array.of(byte))
        controller.close()
      }
    })
    fetchMock.mockResolvedValueOnce(new Response(body))
    const progress = vi.fn((bytes: number, total: number | null) => {
      if (bytes) throw new Error(`listener failed at ${total}`)
    })
    expect(await readFile(await download(pinned, progress))).toEqual(payload)
    const calls = progress.mock.calls
    expect(calls[0]).toEqual([0, null])
    expect(calls.at(-1)).toEqual([payload.length, payload.length])
    expect(calls.length).toBeGreaterThan(2)
    expect(calls.length).toBeLessThan(payload.length)
  })
})

describe('starter cache', () => {
  it('rejects a linked folder, too little space and an unreadable cache entry', async () => {
    const link = join(directory, 'link')
    const real = join(directory, 'real')
    await mkdir(real)
    await symlink(real, link, 'junction')
    await expect(downloadFixedStarterInput(pinned, link, signal)).rejects.toThrow('not a regular directory')
    interceptOnce(
      'statfs',
      (path) => path === real,
      () => ({ bavail: 1n, bsize: 4096n })
    )
    await expect(downloadFixedStarterInput(pinned, real, signal)).rejects.toThrow('free space')
    failOnce('lstat', named(pinned.name), 'EACCES')
    await expect(downloadFixedStarterInput(pinned, real, signal)).rejects.toHaveProperty('code', 'EACCES')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('keeps a valid file that another process published first', async () => {
    const target = join(directory, pinned.name)
    fetchMock.mockImplementationOnce(async () => {
      await writeFile(target, payload)
      return wrap(payload)
    })
    await expect(download(pinned)).resolves.toBe(target)
    expect(await readdir(directory)).toEqual([pinned.name])
  })

  it('reports publication failures', async () => {
    fetchMock.mockImplementation(async () => wrap(payload))
    failOnce('link', named('download'), 'EPERM')
    await expect(download(pinned)).rejects.toHaveProperty('code', 'EPERM')
    failOnce('link', named('download'), 'EEXIST')
    await expect(download(pinned)).rejects.toThrow('changed during publication')
    expect(await readdir(directory)).toEqual([])
  })
})

describe('starter import', () => {
  async function gutenbergImport(bytes: Buffer): Promise<unknown> {
    const path = join(directory, gutenberg.name)
    await writeFile(path, bytes)
    const db = openCatalog(':memory:')
    try {
      return await importStarterInput(db, 'gutenberg', path, signal)
    } finally {
      db.close()
    }
  }

  it.each([
    ['missing columns', gzipSync('Text#,Type,Title\n'), 'expected columns'],
    ['duplicate columns', gzipSync('Text#,Type,Title,Authors,Language,Title\n'), 'expected columns'],
    ['no rows', gzipSync(''), 'catalog is empty'],
    ['a truncated stream', catalogBytes.subarray(0, -9), 'unexpected end of file']
  ])('rejects a Gutenberg catalog with %s', async (_label, bytes, message) => {
    await expect(gutenbergImport(bytes)).rejects.toThrow(message)
  })

  it('checks the free space of the disk that holds the catalog', async () => {
    const path = join(directory, 'input', gutenberg.name)
    await mkdir(dirname(path))
    await writeFile(path, catalogBytes)
    const db = openCatalog(join(directory, 'catalog.db'))
    try {
      interceptOnce(
        'statfs',
        (checked) => checked === directory,
        () => ({ bavail: 1n, bsize: 4096n })
      )
      await expect(importStarterInput(db, 'gutenberg', path, signal)).rejects.toThrow('free space')
      await expect(importStarterInput(db, 'gutenberg', path, signal)).resolves.toEqual({
        records: 1,
        inserted: 1
      })
    } finally {
      db.close()
    }
  })

  /** Import a generated Parquet file whose digest replaces the pinned one. */
  async function parquetImport(id: string, select: string): Promise<{ id: string; paths: string }[]> {
    const path = join(directory, 'fixture.parquet')
    const instance = await DuckDBInstance.create(':memory:')
    const connection = await instance.connect()
    try {
      await connection.run(`COPY (${select}) TO '${path.replaceAll("'", "''")}' (FORMAT PARQUET)`)
    } finally {
      connection.closeSync()
      instance.closeSync()
    }
    const input = { ...starterInput(id), sha256: sha256(await readFile(path)) }
    vi.mocked(starterInput).mockReturnValueOnce(input)
    const db = openCatalog(':memory:')
    try {
      await importStarterInput(db, id, path, signal, undefined, (hint) => ({ ...hint, btih: 'b'.repeat(40) }))
      return db.prepare('SELECT id, paths FROM books').all() as { id: string; paths: string }[]
    } finally {
      db.close()
    }
  }
  const zlibraryRow = (md5: string, id: number): string =>
    `SELECT 'Title' AS title, 'Ada' AS author, 2001 AS year, 'en' AS language, 'PDF' AS extension,
      '${md5}' AS md5, ${id} AS zlibrary_id, 'pilimi-zlib-1-2.torrent' AS pilimi_torrent`

  it('imports a verified Z-Library shard and binds its releases', async () => {
    const md5 = 'a'.repeat(32)
    const [book] = await parquetImport('zlibrary-00', zlibraryRow(md5, 8))
    expect(book.id).toBe(`md5:${md5}`)
    expect(JSON.parse(book.paths)).toEqual([
      {
        torrent_path: 'pilimi-zlib-1-2.torrent',
        collection: 'zlib',
        btih: 'b'.repeat(40),
        file_level1: '8'
      }
    ])
  })

  it('rejects a Z-Library row without any usable identity', async () => {
    await expect(parquetImport('zlibrary-00', zlibraryRow('invalid', 0))).rejects.toThrow(
      'lacks a valid MD5 or source ID'
    )
  })

  it('imports a verified Z-Library 3 shard under its own identities', async () => {
    const books = await parquetImport(
      'zlib3-00',
      `SELECT 'aacid__zlib3_records__20230808T014342Z__42__test' AS aacid, {'zlibrary_id': 42, 'title': 'Title',
        'author': 'Ada', 'year': 2002, 'language': 'en', 'extension': 'PDF', 'md5_reported': '${'c'.repeat(32)}',
        'isbns': ['123']} AS metadata`
    )
    expect(books).toEqual([{ id: 'zlib3:42', paths: '[]' }])
  })
})
