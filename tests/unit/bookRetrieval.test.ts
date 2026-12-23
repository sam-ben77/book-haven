// @vitest-environment node
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MAX_ARCHIVE_BOOK_BYTES,
  MAX_BOOK_ARCHIVE_BYTES,
  bookArchiveFormat
} from '../../src/main/services/bookArchiveFormat'
import {
  ensureTransferSpace,
  retrieveBook,
  verifyBookFile,
  type TorrentRunner,
  type TransferTarget
} from '../../src/main/services/bookTransfer'
import { md5Of, singleFileTorrent } from './helpers/transferFixtures'

const payload = Buffer.from('A small synthetic book.\n')
const md5 = md5Of(payload)
const fileName = `${md5}.txt`
const signal = new AbortController().signal
let dir: string
let root: string
let source: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bh-retrieval-'))
  root = join(dir, 'books')
  source = join(dir, 'source.torrent')
})
afterEach(() => rm(dir, { recursive: true, force: true }))

const deliver = (bytes: Buffer) =>
  vi.fn<TorrentRunner>(async (_manifest, stage) => {
    await writeFile(join(stage, 'payload'), bytes)
  })

async function torrent(name = fileName): Promise<TransferTarget> {
  const fixture = singleFileTorrent(name, payload)
  await writeFile(source, fixture.bytes)
  return { btih: fixture.btih, md5, size: payload.length, index: 1 }
}

describe('book file verification', () => {
  it.each([
    ['another size than expected', { size: payload.length + 1, md5 }, 'expected size'],
    ['another checksum', { size: payload.length, md5: 'a'.repeat(32) }, 'catalog checksum']
  ])('rejects a file with %s', async (_label, target, message) => {
    const path = join(dir, 'book')
    await writeFile(path, payload)
    await expect(verifyBookFile(path, target)).rejects.toThrow(message)
    await expect(verifyBookFile(path, { md5 })).resolves.toBeUndefined()
  })

  it('rejects empty files, folders and oversized archive members', async () => {
    const path = join(dir, 'book')
    await writeFile(path, '')
    await expect(verifyBookFile(path, { md5 })).rejects.toThrow('expected size')
    await truncate(path, MAX_ARCHIVE_BOOK_BYTES + 1)
    await expect(verifyBookFile(path, { md5 })).rejects.toThrow('expected size')
    await expect(verifyBookFile(dir, { md5 })).rejects.toThrow('expected size')
  })
})

describe('transfer space', () => {
  it('rejects oversized pieces and more data than the disk can hold', async () => {
    await expect(ensureTransferSpace(dir, 1, 64 * 1024 ** 2 + 1, 0)).rejects.toThrow('piece size')
    await expect(ensureTransferSpace(dir, Number.MAX_SAFE_INTEGER, 1, 0)).rejects.toThrow('free space')
    await expect(ensureTransferSpace(dir, 1, 1, 0)).resolves.toBeUndefined()
  })
})

describe('book retrieval', () => {
  it('recognizes only ZIP and TAR wrappers', () => {
    expect(['A.ZIP', 'b.Tar', 'c.tar.gz', 'zip'].map(bookArchiveFormat)).toEqual([
      'zip',
      'tar',
      undefined,
      undefined
    ])
  })

  it.each([`${'b'.repeat(32)}.txt`, `${md5}./../x`, `${md5}.TXT`, md5])(
    'rejects the filename %s before touching the disk',
    async (name) => {
      const run = deliver(payload)
      await expect(retrieveBook(source, root, name, await torrent(), signal, run)).rejects.toThrow(
        'Invalid download filename'
      )
      expect(await readdir(dir)).toEqual(['source.torrent'])
      expect(run).not.toHaveBeenCalled()
    }
  )

  it('does not write through a linked download folder', async () => {
    const elsewhere = join(dir, 'elsewhere')
    await mkdir(elsewhere)
    await symlink(elsewhere, root, 'junction')
    await expect(
      retrieveBook(source, root, fileName, await torrent(), signal, deliver(payload))
    ).rejects.toThrow('not a regular directory')
    expect(await readdir(elsewhere)).toEqual([])
  })

  it('asks for a new index when the torrent file is missing or not a file', async () => {
    const target = await torrent()
    for (const path of [join(dir, 'missing.torrent'), dir]) {
      await expect(retrieveBook(path, root, fileName, target, signal, deliver(payload))).rejects.toThrow(
        'indexed torrent file is missing'
      )
    }
  })

  it('selects a file without a digest in its name by its path in the torrent', async () => {
    const target = await torrent('plain name.txt')
    const run = deliver(payload)
    await expect(retrieveBook(source, root, fileName, target, signal, run)).rejects.toThrow(
      'no longer matches'
    )
    await retrieveBook(source, root, fileName, { ...target, nativePath: 'plain name.txt' }, signal, run)
    expect(await readFile(join(root, fileName))).toEqual(payload)
    expect(run).toHaveBeenCalledOnce()
  })

  it.each([
    ['index', { index: 2 }],
    ['size', { size: payload.length + 1 }]
  ])('rejects a changed file %s', async (_label, change) => {
    const run = deliver(payload)
    await expect(
      retrieveBook(source, root, fileName, { ...(await torrent()), ...change }, signal, run)
    ).rejects.toThrow('no longer matches')
    expect(run).not.toHaveBeenCalled()
  })

  it.each([
    ['an unsupported wrapper', { archivePath: 'books.rar' }],
    ['no wrapper', {}],
    ['an oversized wrapper', { archivePath: 'books.zip', size: MAX_BOOK_ARCHIVE_BYTES + 1 }]
  ])('rejects a mapped member with %s', async (_label, change) => {
    const target = { ...(await torrent('books.zip')), member: 'book.txt', ...change }
    await expect(retrieveBook(source, root, fileName, target, signal, deliver(payload))).rejects.toThrow(
      'mapped archive exceeds'
    )
  })

  it('does not extract an archive with an unexpected size', async () => {
    const target = { ...(await torrent('books.zip')), archivePath: 'books.zip', member: 'book.txt' }
    const run = deliver(payload.subarray(1))
    await expect(retrieveBook(source, root, fileName, target, signal, run)).rejects.toThrow(
      'archive has an unexpected size'
    )
    expect(await readdir(root)).toEqual(['.partial'])
  })
})
