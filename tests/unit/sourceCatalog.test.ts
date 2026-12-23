// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openCatalog } from '../../src/main/services/catalog'
import {
  decimalId,
  field,
  listField,
  writeSourceBooks,
  type SourceBook
} from '../../src/main/services/sourceCatalog'

const book = (id: string, extra: Partial<SourceBook> = {}): SourceBook => ({
  id,
  title: `Title ${id}`,
  author: 'Ada',
  year: '',
  language: '',
  format: '',
  isbn: '',
  ...extra
})
async function* stream(...books: SourceBook[]): AsyncGenerator<SourceBook> {
  yield* books
}
const signal = (): AbortSignal => new AbortController().signal
const mapping = JSON.stringify([{ torrent_path: 'new.torrent' }])

let db: ReturnType<typeof openCatalog>
beforeEach(() => {
  db = openCatalog(':memory:')
})
afterEach(() => {
  db.close()
})

const pathsOf = (id: string): unknown => db.prepare('SELECT paths FROM books WHERE id = ?').pluck().get(id)
const collections = (): unknown[] =>
  db.prepare('SELECT book_id FROM book_collections ORDER BY book_id').pluck().all()
const addExisting = (id: string, paths: string): void => {
  db.prepare("INSERT INTO books VALUES (?, 'Existing', '', '', '', '', '', ?)").run(id, paths)
}

describe('source field normalization', () => {
  it('converts finite numbers and big integers, and drops other values', () => {
    expect([1999, 12n, Number.NaN, Number.POSITIVE_INFINITY, null, {}, true].map(field)).toEqual([
      '1999',
      '12',
      '',
      '',
      '',
      '',
      ''
    ])
  })

  it('accepts decimal IDs of up to 18 digits and drops leading zeros', () => {
    expect(['0042', 7, 8n, '000'].map(decimalId)).toEqual(['42', '7', '8', '0'])
    expect(['', '-1', '1'.repeat(19), 1.5, null].map(decimalId)).toEqual(Array(5).fill(undefined))
  })

  it('joins non-empty list items and stops at the field limit', () => {
    expect(listField(['a', '', null, 2])).toBe('a, 2')
    const joined = listField(['x'.repeat(9_999), 'yy', 'never reached'])
    expect(joined).toBe(`${'x'.repeat(9_999)},`)
  })
})

describe('writing source books', () => {
  it('commits an exact full batch once and reports it', async () => {
    const progress = vi.fn()
    const books = Array.from({ length: 500 }, (_, index) => book(`ia:${index}`))
    await expect(
      writeSourceBooks(db, 'Internet Archive', stream(...books), signal(), progress)
    ).resolves.toEqual({ records: 500, inserted: 500 })
    expect(progress.mock.calls).toEqual([[500]])
  })

  it('rejects a source without any supported record', async () => {
    await expect(writeSourceBooks(db, 'Internet Archive', stream(), signal())).rejects.toThrow(
      'no supported book records'
    )
  })

  it('refuses to start during another import or an open transaction', async () => {
    let release = (): void => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const waiting = async function* (): AsyncGenerator<SourceBook> {
      await gate
      yield book('ia:first')
    }
    const first = writeSourceBooks(db, 'Internet Archive', waiting(), signal())
    await expect(
      writeSourceBooks(db, 'Internet Archive', stream(book('ia:second')), signal())
    ).rejects.toThrow('already in progress')
    release()
    await expect(first).resolves.toEqual({ records: 1, inserted: 1 })

    db.exec('BEGIN')
    await expect(
      writeSourceBooks(db, 'Internet Archive', stream(book('ia:third')), signal())
    ).rejects.toThrow('already in progress')
    db.exec('ROLLBACK')
    expect(collections()).toEqual(['ia:first'])
  })

  it('does not write into a transaction opened while the source was read', async () => {
    const intruding = async function* (): AsyncGenerator<SourceBook> {
      yield book('ia:first')
      db.exec('BEGIN')
    }
    await expect(writeSourceBooks(db, 'Internet Archive', intruding(), signal())).rejects.toThrow(
      'already in progress'
    )
    db.exec('ROLLBACK')
    expect(db.prepare('SELECT count(*) FROM books').pluck().get()).toBe(0)
  })

  it('adds paths to a known book but keeps unreadable, foreign and oversized values', async () => {
    const oversized = JSON.stringify(['x'.repeat(1024 * 1024)])
    const existing = {
      'ia:empty': '[]',
      'ia:same': mapping,
      'ia:broken': '{broken',
      'ia:object': '{"kept":true}',
      'ia:oversized': oversized
    }
    for (const [id, paths] of Object.entries(existing)) addExisting(id, paths)
    const books = Object.keys(existing).map((id) => book(id, { paths: mapping }))
    await expect(writeSourceBooks(db, 'Internet Archive', stream(...books), signal())).resolves.toEqual({
      records: 5,
      inserted: 0
    })
    expect(JSON.parse(pathsOf('ia:empty') as string)).toMatchObject([{ torrent_path: 'new.torrent' }])
    expect(pathsOf('ia:same')).toBe(mapping)
    expect(pathsOf('ia:broken')).toBe('{broken')
    expect(pathsOf('ia:object')).toBe('{"kept":true}')
    expect(pathsOf('ia:oversized')).toBe(oversized)
    expect(collections()).toEqual(Object.keys(existing).sort())
  })

  it('links an MD5 record to a book stored under a legacy digest without replacing it', async () => {
    const digest = 'AB'.repeat(16)
    addExisting(digest, mapping)
    const books = stream(book(`md5:${digest.toLowerCase()}`), book(`md5:${'c'.repeat(32)}`))
    await expect(writeSourceBooks(db, 'DuXiu', books, signal())).resolves.toEqual({ records: 2, inserted: 1 })
    expect(db.prepare('SELECT title, paths FROM books WHERE id = ?').get(digest)).toEqual({
      title: 'Existing',
      paths: mapping
    })
    expect(collections()).toEqual([digest, `md5:${'c'.repeat(32)}`])
  })

  it('rolls back the batch when the database refuses a path update', async () => {
    addExisting('ia:known', '[]')
    db.exec(
      "CREATE TRIGGER refuse BEFORE UPDATE OF paths ON books BEGIN SELECT RAISE(ABORT, 'update refused'); END"
    )
    const books = stream(book('ia:new'), book('ia:known', { paths: mapping }))
    await expect(writeSourceBooks(db, 'Internet Archive', books, signal())).rejects.toThrow('update refused')
    expect(db.prepare('SELECT id FROM books').pluck().all()).toEqual(['ia:known'])
    expect(collections()).toEqual([])
  })
})
