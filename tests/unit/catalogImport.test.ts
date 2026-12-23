// @vitest-environment node
import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  catalogCollections,
  catalogDownloadIds,
  importCatalog,
  importCatalogResumable,
  MetadataImportChangedError,
  openCatalog,
  searchCatalogPage
} from '../../src/main/services/catalog'
import { BOOK_SELECTION_LIMIT } from '../../src/shared/inventory'

const MAX_RECORD_BYTES = 8 * 1024 * 1024
const CHUNK_BYTES = 64 * 1024
const md5 = 'a'.repeat(32)
const record = (id: string, data: object = {}, source: object = {}): string =>
  JSON.stringify({ _source: { id, ...source, file_unified_data: { title_best: 'Fixture', ...data } } }) + '\n'
const batch = Array.from({ length: 500 }, (_, i) => record(`id-${i}`)).join('')
let directory: string
let db: Database.Database

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'book-catalog-'))
  db = openCatalog(':memory:')
})
afterEach(() => {
  db.close()
  rmSync(directory, { recursive: true, force: true })
})

function input(contents: string | Buffer, name = 'records.jsonl'): string {
  const path = join(directory, name)
  writeFileSync(path, contents)
  return path
}
const count = (): unknown => db.prepare('SELECT count(*) FROM books').pluck().get()
const book = (id: string): unknown => db.prepare('SELECT * FROM books WHERE id = ?').get(id)

/** Stop after the first committed batch, leaving a checkpoint behind. */
async function pauseAfterBatch(path: string): Promise<void> {
  const controller = new AbortController()
  const result = await importCatalogResumable(db, path, {
    signal: controller.signal,
    onProgress: ({ inserted }) => {
      if (inserted) controller.abort()
    }
  })
  expect(result).toMatchObject({ status: 'paused', inserted: 500 })
}

describe('selected metadata file', () => {
  it('rejects missing files and folders', async () => {
    await expect(importCatalog(db, join(directory, 'missing.jsonl'))).rejects.toThrow('Could not open')
    const folder = join(directory, 'folder.jsonl')
    mkdirSync(folder)
    await expect(importCatalog(db, folder)).rejects.toThrow('Select a regular metadata file')
  })

  it('allows only one catalog operation at a time', async () => {
    const path = input(record('one'))
    const first = importCatalog(db, path)
    await expect(importCatalogResumable(db, path)).rejects.toThrow('already in progress')
    expect(await first).toBe(1)
    db.exec('BEGIN')
    await expect(importCatalog(db, path)).rejects.toThrow('already in progress')
    db.exec('ROLLBACK')
    expect(await importCatalog(db, path)).toBe(0)
  })

  it('reports a file that is deleted during the import as changed', async () => {
    const path = input(batch + record('last'))
    const running = importCatalogResumable(db, path, {
      onProgress: ({ inserted }) => {
        if (inserted) rmSync(path)
      }
    })
    await expect(running).rejects.toBeInstanceOf(MetadataImportChangedError)
    expect(count()).toBe(500)
  })

  it.each(['records.jsonl', 'records.jsonl.gz'])(
    'reports %s as changed when it is cut short',
    async (name) => {
      const path = input(name.endsWith('.gz') ? gzipSync(batch) : batch, name)
      const running = importCatalogResumable(db, path, { onProgress: () => truncateSync(path, 0) })
      await expect(running).rejects.toBeInstanceOf(MetadataImportChangedError)
      expect(count()).toBe(0)
    }
  )
})

describe('metadata record contents', () => {
  it('skips blank lines in an all-or-nothing import but requires a record', async () => {
    expect(await importCatalog(db, input('\n' + record('one') + ' \r\n' + record('two')))).toBe(2)
    await expect(importCatalog(db, input('\n \n'))).rejects.toThrow('contains no records')
  })

  it('uses the outer ID when the source has none', async () => {
    const path = input(JSON.stringify({ _id: 'outer', _source: { file_unified_data: { year_best: 1999 } } }))
    expect(await importCatalog(db, path)).toBe(1)
    expect(book('outer')).toMatchObject({ year: '1999', title: '' })
  })

  it('joins lists without blank entries and limits their length', async () => {
    const isbn = Array.from({ length: 1200 }, (_, i) => String(i).padStart(10, '0'))
    const path = input(
      record('short', { most_likely_language_codes: ['en', '', null, 'fr'] }) +
        record('long', { identifiers_unified: { isbn } })
    )
    await importCatalog(db, path)
    expect(book('short')).toMatchObject({ language: 'en, fr' })
    expect(book('long')).toMatchObject({ isbn: isbn.join(', ').slice(0, 10_000) })
  })

  it('rejects a last record that is one byte over the limit', async () => {
    const [start, end] = record('big', { title_best: '|' }).trim().split('|')
    const sized = (length: number): string => start + 'x'.repeat(length - start.length - end.length) + end
    await expect(importCatalog(db, input(sized(MAX_RECORD_BYTES + 1)))).rejects.toThrow('exceeds 8 MiB')
    expect(await importCatalog(db, input(sized(MAX_RECORD_BYTES)))).toBe(1)
  })

  it('stores one book per MD5 under its existing ID and records its release hints', async () => {
    const paths = { torrent_paths: [{ torrent_path: 'books.torrent', collection: 'zlib' }] }
    expect(await importCatalog(db, input(record(md5.toUpperCase(), {}, paths) + record(`md5:${md5}`)))).toBe(
      1
    )
    expect(book(`md5:${md5}`)).toMatchObject({ title: 'Fixture' })
    expect(db.prepare('SELECT name, collection FROM book_scoped_manifest_hints').all()).toEqual([
      { name: 'books.torrent', collection: 'zlib' }
    ])
    const legacy = 'B'.repeat(32)
    db.prepare("INSERT INTO books VALUES (?, 'Legacy', '', '', '', '', '', '[]')").run(legacy)
    expect(await importCatalog(db, input(record(`md5:${legacy.toLowerCase()}`)))).toBe(0)
    expect(book(legacy)).toMatchObject({ title: 'Legacy' })
    expect(count()).toBe(2)
  })

  it('binds release paths to the inventory during a resumable import', async () => {
    const torrent_paths = [{ torrent_path: 'books.torrent', collection: 'zlib' }]
    const path = input(record('bound', {}, { torrent_paths }) + record('unmapped'))
    const btih = '1'.repeat(40)
    await importCatalogResumable(db, path, { bindRelease: (hint) => ({ ...hint, btih }) })
    expect(JSON.parse((book('bound') as { paths: string }).paths)).toEqual([{ ...torrent_paths[0], btih }])
    expect(book('unmapped')).toMatchObject({ paths: '[]' })
  })

  it('keeps the search index in step with changed authors and other fields', async () => {
    const versions = [
      { author_best: 'First' },
      { author_best: 'First', year_best: '2001' },
      { author_best: 'Second', year_best: '2001' }
    ]
    const path = input(versions.map((data) => record('same', data)).join(''))
    expect(await importCatalogResumable(db, path)).toMatchObject({ inserted: 1, updated: 2, unchanged: 0 })
    expect(book('same')).toMatchObject({ author: 'Second', year: '2001' })
    expect(searchCatalogPage(db, 'First', 0).total).toBe(0)
    expect(searchCatalogPage(db, 'Second', 0).total).toBe(1)
  })
})

describe('interrupted and damaged imports', () => {
  it('reports the original error when SQLite already ended the transaction', async () => {
    db.exec(`CREATE TRIGGER refuse BEFORE INSERT ON books WHEN new.id = 'bad'
      BEGIN SELECT raise(ROLLBACK, 'refused by trigger'); END`)
    await expect(importCatalog(db, input(record('good') + record('bad')))).rejects.toThrow(
      'refused by trigger'
    )
    expect(db.inTransaction).toBe(false)
    expect(count()).toBe(0)
  })

  it('refuses to continue when a book is neither inserted nor found', async () => {
    db.pragma('foreign_keys = OFF')
    db.exec('CREATE TRIGGER ignore_books BEFORE INSERT ON books BEGIN SELECT raise(IGNORE); END')
    await expect(importCatalogResumable(db, input(record('lost')))).rejects.toThrow(
      'disappeared during import'
    )
    expect(db.prepare('SELECT count(*) FROM metadata_import_checkpoints').pluck().get()).toBe(0)
  })

  it('pauses a compressed file without reading it when it is already stopped', async () => {
    const path = input(gzipSync(batch), 'records.jsonl.gz')
    const result = await importCatalogResumable(db, path, { signal: AbortSignal.abort() })
    expect(result).toMatchObject({ status: 'paused', committedBytes: 0, inserted: 0 })
    expect(await importCatalogResumable(db, path)).toMatchObject({ status: 'complete', inserted: 500 })
  })

  it('pauses when it is stopped while the first bytes are being read', async () => {
    const controller = new AbortController()
    const result = await importCatalogResumable(db, input(batch), {
      signal: controller.signal,
      onProgress: () => queueMicrotask(() => controller.abort())
    })
    expect(result).toMatchObject({ status: 'paused', committedBytes: 0 })
    expect(count()).toBe(0)
  })

  it('pauses when it is stopped between two decompressed chunks', async () => {
    // The first batch ends exactly with the first decompressed chunk.
    const padding = CHUNK_BYTES - Buffer.byteLength(batch)
    const first = batch.slice(0, -1) + ' '.repeat(padding) + '\n'
    expect(Buffer.byteLength(first)).toBe(CHUNK_BYTES)
    const path = input(gzipSync(first + batch.replaceAll('id-', 'more-')), 'records.jsonl.gz')
    await pauseAfterBatch(path)
    expect(await importCatalogResumable(db, path)).toMatchObject({ status: 'complete', inserted: 1000 })
  })

  it('does not overwrite a checkpoint that another import has advanced', async () => {
    const running = importCatalogResumable(db, input(batch + record('last')), {
      onProgress: ({ inserted }) => {
        if (inserted) db.exec('UPDATE metadata_import_checkpoints SET revision = revision + 1')
      }
    })
    await expect(running).rejects.toThrow('changed by another import')
    expect(count()).toBe(500)
  })

  it.each([
    ['is longer than the file', 'committedBytes = committedBytes + 1'],
    ['is complete although the file continues', 'complete = 1']
  ])('rejects a checkpoint that %s', async (_label, change) => {
    const path = input(change.startsWith('complete') ? batch + record('last') : batch)
    await pauseAfterBatch(path)
    db.exec(`UPDATE metadata_import_checkpoints SET ${change}`)
    await expect(importCatalogResumable(db, path)).rejects.toBeInstanceOf(MetadataImportChangedError)
    expect(count()).toBe(500)
  })

  it('rejects a checkpoint whose offset is not a whole number of bytes', async () => {
    const path = input(batch)
    await pauseAfterBatch(path)
    const digest = createHash('sha256').digest('hex')
    db.prepare('UPDATE metadata_import_checkpoints SET committedBytes = 0.5, digest = ?').run(digest)
    await expect(importCatalogResumable(db, path)).rejects.toThrow('exceeds the supported size')
  })
})

describe('catalog selections', () => {
  const add = (id: string, title: string): void => {
    const { lastInsertRowid } = db
      .prepare("INSERT INTO books VALUES (?, ?, '', '', '', '', '', '[]')")
      .run(id, title)
    db.prepare("INSERT INTO book_terms(rowid, title, author) VALUES (?, ?, '')").run(lastInsertRowid, title)
  }

  it('lists each collection once in alphabetical order', () => {
    expect(catalogCollections(db)).toEqual([])
    for (const id of ['a', 'b']) add(id, 'Title')
    const collect = db.prepare('INSERT INTO book_collections VALUES (?, ?)')
    for (const [id, name] of [
      ['a', 'Zeta'],
      ['a', 'Alpha'],
      ['b', 'Zeta']
    ])
      collect.run(id, name)
    expect(catalogCollections(db)).toEqual(['Alpha', 'Zeta'])
  })

  it('selects all matches for download up to the limit', () => {
    db.transaction(() => {
      for (let i = 0; i < BOOK_SELECTION_LIMIT; i++) add(`id-${i}`, 'Common')
    })()
    expect(catalogDownloadIds(db, 'common')).toHaveLength(BOOK_SELECTION_LIMIT)
    expect(catalogDownloadIds(db, '!!!')).toEqual([])
    add('one-more', 'Common')
    expect(() => catalogDownloadIds(db, 'common')).toThrow('Too many matching books')
  })
})
