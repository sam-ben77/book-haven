// @vitest-environment node
import type Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { normalizeIsbnQuery, parseBookQuery } from '../../src/main/services/bookPage'
import { openCatalog } from '../../src/main/services/catalog'
import { addBook, addBooks, initializeLibrary, listBooks, removeBooks } from '../../src/main/services/library'
import { BOOK_SELECTION_LIMIT } from '../../src/shared/inventory'

describe('book query validation', () => {
  it('expands known language codes to their variants and English name, and keeps other codes as they are', () => {
    expect(JSON.parse(parseBookQuery('', 0, { language: ' DE ' }).lang)).toEqual([
      'de',
      'deu',
      'ger',
      'german'
    ])
    expect(JSON.parse(parseBookQuery('', 0, { language: 'tlh' }).lang)).toEqual(['tlh'])
    expect(parseBookQuery('', 0, { language: ' ' }).lang).toBe('')
  })

  it.each([
    [{ collection: 5 }, 'Invalid collection filter'],
    [{ collection: 'c'.repeat(101) }, 'Invalid collection filter'],
    [{ language: 5 }, 'Invalid language filter'],
    [{ language: 'l'.repeat(101) }, 'Invalid language filter'],
    [{ language: 'en,fr' }, 'Invalid language filter'],
    [{ sort: { field: 'title', direction: 'sideways' } }, 'Invalid book sort'],
    [[], 'Invalid book query'],
    [null, 'Invalid book query']
  ])('rejects the malformed options %j', (options, message) => {
    expect(() => parseBookQuery('', 0, options)).toThrow(message)
  })

  it('recognizes only complete ISBNs', () => {
    expect(normalizeIsbnQuery('ISBN-10: 0-8044-2957-X')).toBe('080442957x')
    expect(normalizeIsbnQuery('97801403287')).toBe('')
  })
})

describe('library pages', () => {
  let db: Database.Database
  beforeEach(() => {
    db = openCatalog(':memory:')
    initializeLibrary(db)
    db.prepare("INSERT INTO books VALUES ('a', 'Title', 'Writer', '', '', '', '', '[]')").run()
  })
  afterEach(() => {
    db.close()
  })

  it('lists every collection of a book in alphabetical order', () => {
    const collect = db.prepare("INSERT INTO book_collections VALUES ('a', ?)")
    for (const name of ['Second', 'First', 'Third']) collect.run(name)
    addBook(db, 'a')
    expect(listBooks(db).books).toMatchObject([{ id: 'a', collections: ['First', 'Second', 'Third'] }])
    expect(listBooks(db, '', 0, { collection: 'Second' }).total).toBe(1)
    expect(listBooks(db, '', 0, { collection: 'Other' }).total).toBe(0)
  })

  it('refuses bulk changes without a list or above the selection limit', () => {
    const tooMany = Array.from({ length: BOOK_SELECTION_LIMIT + 1 }, () => 'a')
    for (const ids of ['a', undefined, tooMany]) expect(() => addBooks(db, ids)).toThrow('Invalid book IDs')
    expect(listBooks(db).total).toBe(0)
    expect(addBooks(db, tooMany.slice(1))).toBe(1)
    expect(() => removeBooks(db, tooMany)).toThrow('Invalid book IDs')
    expect(listBooks(db).total).toBe(1)
  })
})
