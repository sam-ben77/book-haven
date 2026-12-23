// @vitest-environment node
import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { retrieveBook } from '../../src/main/services/bookTransfer'
import { MAX_BOOK_ARCHIVE_BYTES } from '../../src/main/services/bookArchiveFormat'
import { openCatalog } from '../../src/main/services/catalog'
import { DownloadQueue, type DownloadDependencies } from '../../src/main/services/downloads'
import { openInventory } from '../../src/main/services/inventory'
import { indexManifest } from '../../src/main/services/manifestIndex'
import { errno } from './helpers/fsFaults'
import { md5Of, singleFileTorrent, storedZip } from './helpers/transferFixtures'

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: vi.fn()
}))

const payload = Buffer.from('A small synthetic book.\n')
const md5 = md5Of(payload)
const bookId = `md5:${md5}`
const GUTENBERG_ID = 'gutenberg:84'

let dir: string
let databasePath: string
let catalog: Database.Database
let inventory: Database.Database
let queue: DownloadQueue
const settings = { downloadDirectory: '', concurrency: 1, retryLimit: 0, downloadKiBps: 4, uploadKiBps: 2 }
const transfer = vi.fn<typeof retrieveBook>()

function openQueue(options: Partial<DownloadDependencies> = {}): DownloadQueue {
  queue = new DownloadQueue({
    catalog,
    inventory,
    databasePath,
    directory: dir,
    settings: () => settings,
    transfer,
    ...options
  })
  return queue
}

function addBook(id: string, format = 'txt', paths: unknown = []): void {
  catalog
    .prepare('INSERT INTO books VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, `Title of ${id}`, '', '', '', format, '', JSON.stringify(paths))
}

async function addTorrent(name: string, bytes = payload): Promise<string> {
  const fixture = singleFileTorrent(name, bytes)
  const source = join(dir, `${fixture.btih}.torrent`)
  await writeFile(source, fixture.bytes)
  inventory
    .prepare('INSERT INTO releases VALUES (?, ?, ?, 0, ?)')
    .run(fixture.btih, 'fixture.torrent', 'test', fixture.size)
  indexManifest(inventory, fixture.btih, source)
  return fixture.btih
}

async function addIndexedBook(): Promise<void> {
  addBook(bookId)
  await addTorrent(`${md5}.txt`)
}

function changeRow(sql: string, ...values: unknown[]): void {
  const db = new Database(databasePath)
  try {
    db.prepare(sql).run(...values)
  } finally {
    db.close()
  }
}

const status = (): string => queue.list()[0].status
const settled = (expected: string): Promise<void> => vi.waitFor(() => expect(status()).toBe(expected))

/** A transfer that only ends when it is paused. */
const stall: typeof retrieveBook = (_source, _root, _name, _target, signal) =>
  new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bh-queue-'))
  databasePath = join(dir, 'downloads.db')
  catalog = openCatalog(':memory:')
  inventory = openInventory(':memory:')
  Object.assign(settings, { downloadDirectory: join(dir, 'books'), concurrency: 1 })
  transfer.mockReset().mockResolvedValue(undefined)
})
afterEach(async () => {
  await queue.stop()
  catalog.close()
  inventory.close()
  vi.restoreAllMocks()
  await rm(dir, { recursive: true, force: true })
})

describe('download selection', () => {
  it.each([[undefined], [[]], [[1]], [['']], [['x'.repeat(10_001)]], [Array(1001).fill('id')]])(
    'rejects an invalid selection (case %#)',
    (selection) => {
      openQueue()
      expect(() => queue.enqueueMany(selection)).toThrow(/Invalid (download selection|book ID)/)
      expect(queue.list()).toEqual([])
    }
  )

  it('explains why each book cannot be downloaded', async () => {
    openQueue()
    const unlinked = 'a'.repeat(32)
    const empty = 'b'.repeat(32)
    addBook('md5:unsupported', 'doc')
    addBook(unlinked)
    addBook(empty)
    await addTorrent(`${empty}.txt`, Buffer.alloc(0))
    await addIndexedBook()
    inventory.prepare('DELETE FROM manifest_locations').run()
    expect(queue.enqueueMany(['md5:unsupported', unlinked, empty, bookId])).toEqual({
      queued: 0,
      existing: 0,
      skipped: [
        {
          bookId: 'md5:unsupported',
          title: 'Title of md5:unsupported',
          reason: expect.stringMatching(/format is not supported/)
        },
        {
          bookId: unlinked,
          title: `Title of ${unlinked}`,
          reason: expect.stringMatching(/No indexed torrent/)
        },
        { bookId: empty, title: `Title of ${empty}`, reason: expect.stringMatching(/Re-index/) },
        { bookId, title: `Title of ${bookId}`, reason: expect.stringMatching(/Re-index/) }
      ]
    })
    expect(transfer).not.toHaveBeenCalled()
  })

  it('accepts no more entries than the queue limit', () => {
    openQueue()
    const db = new Database(databasePath)
    const insert =
      db.prepare(`INSERT INTO downloads (id,book_id,title,fileName,size,status,btih,md5,"index",directory)
      VALUES (?, ?, '', '', 0, 'completed', '', '', 0, '')`)
    db.transaction(() => {
      for (let i = 0; i < 999; i++) insert.run(`${i}`, `book ${i}`)
    })()
    db.close()
    addBook(GUTENBERG_ID, 'epub')
    addBook('gutenberg:85', 'epub')
    settings.concurrency = 0
    expect(queue.enqueueMany([GUTENBERG_ID, 'gutenberg:85'])).toEqual({
      queued: 1,
      existing: 0,
      skipped: [
        { bookId: 'gutenberg:85', title: 'Title of gutenberg:85', reason: 'The download queue is full.' }
      ]
    })
  })
})

describe('queue control', () => {
  it('summarizes, pauses and removes queued entries without starting them', async () => {
    transfer.mockImplementation(stall)
    openQueue({ downloadGutenberg: vi.fn() })
    await addIndexedBook()
    addBook(GUTENBERG_ID, 'epub')
    const running = queue.enqueue(bookId)
    const waiting = queue.enqueue(GUTENBERG_ID)
    expect(queue.summary()).toEqual({
      active: 1,
      queued: 1,
      transfers: [{ id: running.id, title: running.title }]
    })
    await queue.pause(waiting.id)
    expect(queue.list().map((item) => item.status)).toEqual(['paused', 'downloading'])
    await queue.pause(waiting.id)
    queue.resume(running.id)
    expect(queue.summary()).toMatchObject({ active: 1, queued: 0 })
    queue.resume(waiting.id)
    expect(queue.summary()).toMatchObject({ active: 1, queued: 1 })
    await Promise.all([queue.remove(waiting.id), queue.remove(waiting.id)])
    expect(queue.list()).toHaveLength(1)
    await expect(queue.remove(waiting.id)).rejects.toThrow('no longer exists')
  })

  it('pauses running and waiting entries when it stops and refuses further work', async () => {
    transfer.mockImplementation(stall)
    const onChanged = vi.fn()
    openQueue({ onChanged })
    await addIndexedBook()
    addBook(GUTENBERG_ID, 'epub')
    const { id } = queue.enqueue(bookId)
    queue.enqueue(GUTENBERG_ID)
    const revision = onChanged.mock.lastCall![0]
    const stopped = queue.stop()
    expect(queue.stop()).toBe(stopped)
    expect(onChanged).toHaveBeenCalledWith(revision + 1)
    expect(() => queue.enqueue(bookId)).toThrow('shutting down')
    expect(() => queue.resume(id)).toThrow('shutting down')
    await expect(queue.remove(id)).rejects.toThrow('shutting down')
    await stopped
    openQueue()
    expect(queue.list().map((item) => item.status)).toEqual(['paused', 'paused'])
  })

  it('logs a failing change listener without stopping the queue', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const failure = new Error('listener failed')
    transfer.mockRejectedValue(new Error('No peers.'))
    openQueue({
      onChanged: () => {
        if (queue.list()[0]?.status === 'failed') throw failure
      }
    })
    await addIndexedBook()
    queue.enqueue(bookId)
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith('Download queue could not update:', failure))
    expect(queue.list()[0]).toMatchObject({ status: 'failed', error: 'No peers.' })
    expect(queue.summary()).toEqual({ active: 0, queued: 0, transfers: [] })
  })
})

describe('torrent downloads', () => {
  it('runs aria2 with the configured limits, reports progress and publishes the book', async () => {
    vi.mocked(spawn).mockImplementation(((_file: string, args: readonly string[]) => {
      const output = Object.assign(new EventEmitter(), { setEncoding: () => output })
      const child = Object.assign(new EventEmitter(), { stdout: output, kill: vi.fn() })
      const stage = args.find((arg) => arg.startsWith('--dir='))!.slice('--dir='.length)
      void writeFile(join(stage, 'payload'), payload).then(() => {
        output.emit('data', '[#a 1B/2B(50%)]\r')
        child.emit('close', 0)
      })
      return child as unknown as ChildProcess
    }) as typeof spawn)
    const onProgress = vi.fn()
    openQueue({ transfer: undefined, onProgress })
    await addIndexedBook()
    const { id } = queue.enqueue(bookId)
    await settled('completed')
    expect(await readFile(await queue.completedFile(id))).toEqual(payload)
    expect(onProgress).toHaveBeenCalledWith(id, 50)
    expect(vi.mocked(spawn).mock.lastCall![1]).toEqual(
      expect.arrayContaining(['--max-download-limit=4096', '--max-upload-limit=2048', '--enable-dht=true'])
    )
  })

  it('downloads an archive member and verifies the extracted file, not the archive size', async () => {
    const path = [{ torrent_path: 'fixture.torrent', file_level1: 'books.zip', file_level2: 'a.txt' }]
    addBook(bookId, 'txt', path)
    await addTorrent('books.zip', Buffer.alloc(500, 1))
    transfer.mockImplementation(async (_source, root, name) => {
      await mkdir(root)
      await writeFile(join(root, name), payload)
    })
    openQueue()
    const { id } = queue.enqueue(bookId)
    await settled('completed')
    expect(queue.list()[0]).toMatchObject({ fromArchive: true, size: 500 })
    expect(transfer.mock.lastCall![3]).toMatchObject({ archivePath: 'books.zip', member: 'a.txt' })
    expect(await readFile(await queue.completedFile(id))).toEqual(payload)
  })

  it('does not queue a member of an oversized archive', async () => {
    addBook(bookId, 'txt', [
      { torrent_path: 'fixture.torrent', file_level1: 'books.zip', file_level2: 'a.txt' }
    ])
    await addTorrent('books.zip')
    inventory.prepare('UPDATE manifest_files SET size = ?').run(MAX_BOOK_ARCHIVE_BYTES + 1)
    openQueue()
    expect(() => queue.enqueue(bookId)).toThrow('exceeds the supported size limit')
  })

  it.each([
    ['match', 'UPDATE manifest_files SET size = size + 1', 'indexed match changed'],
    ['torrent file', 'DELETE FROM manifest_locations', 'torrent file is unavailable']
  ])('fails when the indexed %s changed after queueing', async (_label, sql, message) => {
    settings.concurrency = 0
    openQueue()
    await addIndexedBook()
    queue.enqueue(bookId)
    inventory.exec(sql)
    settings.concurrency = 1
    queue.pump()
    await settled('failed')
    expect(queue.list()[0].error).toContain(message)
    expect(transfer).not.toHaveBeenCalled()
  })

  it('hides file system details from the error message', async () => {
    transfer.mockRejectedValue(errno('EACCES'))
    openQueue()
    await addIndexedBook()
    queue.enqueue(bookId)
    await settled('failed')
    expect(queue.list()[0].error).toBe('Could not access the download files or folder.')
  })
})

describe('saved entries', () => {
  it('upgrades a table without folder and archive columns and keeps its entries', () => {
    changeRow(`CREATE TABLE downloads (id TEXT PRIMARY KEY, book_id TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
      fileName TEXT NOT NULL, size INTEGER NOT NULL, status TEXT NOT NULL, error TEXT, btih TEXT NOT NULL,
      md5 TEXT NOT NULL, "index" INTEGER NOT NULL)`)
    changeRow("INSERT INTO downloads VALUES ('1', ?, 'Old', 'old.txt', 5, 'queued', NULL, '', '', 1)", bookId)
    openQueue()
    expect(queue.list()).toEqual([
      { id: '1', title: 'Old', fileName: 'old.txt', size: 5, status: 'paused', error: null }
    ])
    const db = new Database(databasePath)
    const row = db.prepare('SELECT directory, archivePath, member, nativePath FROM downloads').get()
    db.close()
    expect(row).toEqual({ directory: dir, archivePath: null, member: null, nativePath: null })
  })

  it.each([
    [bookId, '../book.txt'],
    [bookId, `${'a'.repeat(32)}.txt`],
    [bookId, `${md5}.exe`],
    [bookId, `${md5}.txt.exe`],
    [GUTENBERG_ID, 'pg85.epub']
  ])('does not use an altered filename of %s: %s', async (id, fileName) => {
    const downloadGutenberg = vi.fn()
    settings.concurrency = 0
    openQueue({ downloadGutenberg })
    await addIndexedBook()
    addBook(GUTENBERG_ID, 'epub')
    queue.enqueue(id)
    changeRow('UPDATE downloads SET fileName = ?', fileName)
    settings.concurrency = 1
    queue.pump()
    await settled('failed')
    expect(queue.list()[0].error).toBe('Invalid download filename or directory.')
    expect(transfer).not.toHaveBeenCalled()
    expect(downloadGutenberg).not.toHaveBeenCalled()
  })

  it.each([bookId, GUTENBERG_ID])('does not use a relative folder for %s', async (id) => {
    settings.concurrency = 0
    openQueue()
    await addIndexedBook()
    addBook(GUTENBERG_ID, 'epub')
    queue.enqueue(id)
    changeRow("UPDATE downloads SET directory = 'relative'")
    settings.concurrency = 1
    queue.pump()
    await settled('failed')
    expect(queue.list()[0].error).toBe('Invalid download filename or directory.')
  })

  it('opens only completed files that are still in a regular folder', async () => {
    settings.concurrency = 0
    openQueue()
    await addIndexedBook()
    const { id } = queue.enqueue(bookId)
    await expect(queue.completedFile(id)).rejects.toThrow('Only completed downloads')
    settings.concurrency = 1
    queue.pump()
    await settled('completed')
    await expect(queue.completedFile(id)).rejects.toThrow('missing or has changed')
    await writeFile(settings.downloadDirectory, 'a file instead of the folder')
    await expect(queue.completedFile(id)).rejects.toThrow('missing or has changed')
  })
})

describe('Project Gutenberg downloads', () => {
  it('forwards the reported progress and keeps an existing verified file', async () => {
    const epub = storedZip([['mimetype', 'application/epub+zip']])
    await mkdir(settings.downloadDirectory)
    await writeFile(join(settings.downloadDirectory, 'pg84.epub'), epub)
    const request = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'))
    openQueue()
    addBook(GUTENBERG_ID, 'epub')
    addBook('gutenberg:85', 'epub')
    queue.enqueue(GUTENBERG_ID)
    await settled('completed')
    expect(queue.list()[0].size).toBe(epub.length)
    expect(request).not.toHaveBeenCalled()
    await queue.stop()

    const onProgress = vi.fn()
    openQueue({
      onProgress,
      downloadGutenberg: async (_number, _root, _name, _signal, options) => {
        options?.onProgress?.(40)
        return { size: 1, md5 }
      }
    })
    const { id } = queue.enqueue('gutenberg:85')
    await settled('completed')
    expect(onProgress).toHaveBeenCalledWith(id, 40)
  })
})
