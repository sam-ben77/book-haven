// @vitest-environment node
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'
import { expect, it, vi } from 'vitest'
import { RetryableTransferError } from '../../src/main/services/bookTransfer'
import { openCatalog } from '../../src/main/services/catalog'
import { DownloadQueue } from '../../src/main/services/downloads'
import { downloadGutenbergBook } from '../../src/main/services/gutenbergDownload'
import { openInventory } from '../../src/main/services/inventory'

/** A one-entry, uncompressed ZIP. */
function zip(name: string, text: string): Buffer {
  const file = Buffer.from(name),
    data = Buffer.from(text),
    sum = crc32(data)
  const local = Buffer.alloc(30),
    central = Buffer.alloc(46),
    end = Buffer.alloc(22)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt32LE(sum, 14)
  local.writeUInt32LE(data.length, 18)
  local.writeUInt32LE(data.length, 22)
  local.writeUInt16LE(file.length, 26)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(20, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt32LE(sum, 16)
  central.writeUInt32LE(data.length, 20)
  central.writeUInt32LE(data.length, 24)
  central.writeUInt16LE(file.length, 28)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(46 + file.length, 12)
  end.writeUInt32LE(30 + file.length + data.length, 16)
  return Buffer.concat([local, file, data, central, file, end])
}
const epub = zip('mimetype', 'application/epub+zip')
const signal = new AbortController().signal

async function withFolder(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'bh-gutenberg-'))
  try {
    await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

it('falls back to the plain EPUB, publishes it and keeps an existing file', () =>
  withFolder(async (dir) => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('', { status: 404 }))
      .mockResolvedValueOnce(
        new Response(new Uint8Array(epub), { headers: { 'content-length': String(epub.length) } })
      )
    const options = { fetch: request, intervalMs: 0, onProgress: vi.fn() }
    const saved = await downloadGutenbergBook('84', dir, 'pg84.epub', signal, options)
    expect(saved.size).toBe(epub.length)
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      'https://gutenberg.pglaf.org/cache/epub/84/pg84-images-3.epub',
      'https://gutenberg.pglaf.org/cache/epub/84/pg84.epub'
    ])
    expect(options.onProgress).toHaveBeenLastCalledWith(100)
    expect(await readdir(dir)).toEqual(['pg84.epub'])
    expect(await downloadGutenbergBook('84', dir, 'pg84.epub', signal, options)).toEqual(saved)
    expect(request).toHaveBeenCalledTimes(2)
  }))

it('rejects missing books, non-EPUB content and unsafe names, and marks busy servers as retryable', () =>
  withFolder(async (dir) => {
    const get = (make: () => Response) =>
      downloadGutenbergBook('84', dir, 'pg84.epub', signal, { fetch: async () => make(), intervalMs: 0 })
    await expect(get(() => new Response('', { status: 404 }))).rejects.toThrow('no EPUB')
    await expect(get(() => new Response('<html>'))).rejects.toThrow('not a valid EPUB')
    await expect(get(() => new Response(new Uint8Array(zip('mimetype', 'text/plain'))))).rejects.toThrow(
      'not a valid EPUB'
    )
    await expect(get(() => new Response('', { status: 429 }))).rejects.toBeInstanceOf(RetryableTransferError)
    await expect(downloadGutenbergBook('84', dir, '../pg84.epub', signal)).rejects.toThrow('Invalid')
    expect(await readdir(dir)).toEqual([])
  }))

it('queues Gutenberg books without a torrent and verifies them when opened', () =>
  withFolder(async (dir) => {
    const catalog = openCatalog(':memory:'),
      inventory = openInventory(':memory:')
    const transfer = vi.fn()
    const queue = new DownloadQueue({
      catalog,
      inventory,
      databasePath: ':memory:',
      directory: dir,
      transfer,
      downloadGutenberg: (number, root, name, abort) =>
        downloadGutenbergBook(number, root, name, abort, {
          fetch: async () => new Response(new Uint8Array(epub)),
          intervalMs: 0
        })
    })
    try {
      catalog
        .prepare('INSERT INTO books VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run('gutenberg:84', 'Frankenstein', '', '', 'en', 'epub', '', '[]')
      const item = queue.enqueue('gutenberg:84')
      await vi.waitFor(() =>
        expect(queue.list()[0]).toMatchObject({
          status: 'completed',
          direct: true,
          fileName: 'pg84.epub',
          size: epub.length
        })
      )
      expect(await readFile(await queue.completedFile(item.id))).toEqual(epub)
      expect(transfer).not.toHaveBeenCalled()
      await queue.remove(item.id)
      expect(await readdir(dir)).toEqual(['pg84.epub'])
    } finally {
      await queue.stop()
      catalog.close()
      inventory.close()
    }
  }))
