// @vitest-environment node
import type Database from 'better-sqlite3'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openCatalog, searchCatalogPage } from '../../src/main/services/catalog'
import { importLibgenTable } from '../../src/main/services/libgenImport'

const header = 'ID,MD5,Title,Author,Year,Language,Extension'
const hash = (n: number): string => n.toString(16).padStart(32, '0')
const row = (n: number, md5 = hash(n)): string => `${n},${md5},Table book ${n},Writer,2001,English,PDF`
let directory: string
let db: Database.Database

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'book-haven-libgen-'))
  db = openCatalog(':memory:')
})
afterEach(() => {
  db.close()
  rmSync(directory, { recursive: true, force: true })
})

function table(...lines: string[]): string {
  const path = join(directory, 'table.dat.gz')
  writeFileSync(path, gzipSync(lines.join('\n') + '\n'))
  return path
}
const signal = (): AbortSignal => new AbortController().signal
const count = (): unknown => db.prepare('SELECT count(*) FROM books').pluck().get()

describe('LibGen table import', () => {
  it('names the nonfiction release of each block of 1000 records', async () => {
    await importLibgenTable(db, table(header, row(12), row(45_678)), 'nonfiction', signal(), vi.fn())
    const paths = db.prepare('SELECT paths FROM books ORDER BY rowid').pluck().all() as string[]
    const collection = 'libgen_rs_non_fic'
    expect(paths.map((value) => JSON.parse(value))).toEqual([
      [{ torrent_path: `external/${collection}/r_000.torrent`, collection }],
      [{ torrent_path: `external/${collection}/r_45000.torrent`, collection }]
    ])
    expect(searchCatalogPage(db, 'Table', 0).books[0].collections).toEqual(['LibGen.rs nonfiction'])
  })

  it('commits every 500 records and reports the total again at the end', async () => {
    const rows = Array.from({ length: 1000 }, (_, i) => row(i + 1))
    const committed: unknown[][] = []
    await importLibgenTable(db, table(header, ...rows), 'fiction', signal(), (n) =>
      committed.push([n, count()])
    )
    expect(committed).toEqual([
      [500, 500],
      [1000, 1000],
      [1000, 1000]
    ])
  })

  it('keeps the committed batch when it is stopped', async () => {
    const controller = new AbortController()
    const path = table(header, ...Array.from({ length: 501 }, (_, i) => row(i + 1)))
    await expect(
      importLibgenTable(db, path, 'fiction', controller.signal, () => controller.abort())
    ).rejects.toHaveProperty('name', 'AbortError')
    expect(count()).toBe(500)
  })

  it.each([
    ['a missing column', [header.replace(',Year', ''), row(1)], 'does not have the expected columns'],
    ['a repeated column', [header + ',Title', row(1) + ',x'], 'does not have the expected columns'],
    ['a header without records', [header], 'contains no book records'],
    ['a non-numeric ID', [header, row(1), 'x' + row(2)], 'Invalid LibGen record at row 3.'],
    ['a malformed hash', [header, row(1, 'abc')], 'Invalid LibGen record at row 2.']
  ])('rejects a table with %s without storing books', async (_label, lines, message) => {
    await expect(importLibgenTable(db, table(...lines), 'fiction', signal(), vi.fn())).rejects.toThrow(
      message
    )
    expect(count()).toBe(0)
  })
})
