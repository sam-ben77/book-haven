// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openCatalog } from '../../src/main/services/catalog'
import { openInventory } from '../../src/main/services/inventory'
import { getZlib3FileMapping, importZlib3FileMap } from '../../src/main/services/zlib3Mapping'

const HEADER = 'aacid,primary_id,md5,byte_offset,byte_length'
const STAMP = '20230808T051503Z'
const OTHER_STAMP = '20230909T051503Z'
const md5 = 'a'.repeat(32)
const releaseName = (stamp: string, end = stamp): string =>
  `annas_archive_data__aacid__zlib3_files__${stamp}--${end}.torrent`
const fileName = (id: number, stamp = STAMP): string => `aacid__zlib3_files__${stamp}__${id}__A`
const row = (id: number, primaryId = id, stamp = STAMP): string =>
  `${fileName(id, stamp)},${primaryId},${md5},0,1`

let root: string, path: string
let catalog: ReturnType<typeof openCatalog>, inventory: ReturnType<typeof openInventory>
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'book-haven-zlib3-rows-'))
  path = join(root, 'map.csv.gz')
  catalog = openCatalog(':memory:')
  inventory = openInventory(':memory:')
})
afterEach(() => {
  catalog.close()
  inventory.close()
  rmSync(root, { recursive: true, force: true })
})

const addRelease = (hash: string, name: string): void => {
  inventory.prepare("INSERT INTO releases VALUES (?, ?, 'zlib', 0, 1)").run(hash.repeat(40), name)
}
const addReported = (...ids: number[]): void => {
  catalog.exec(
    'CREATE TABLE IF NOT EXISTS zlib3_reported_hashes (book_id TEXT, md5 TEXT, PRIMARY KEY (book_id, md5))'
  )
  for (const id of ids)
    catalog.prepare('INSERT INTO zlib3_reported_hashes VALUES (?, ?)').run(`zlib3:${id}`, md5)
}
const run = (lines: string[], progress: (rows: number) => void = () => undefined): Promise<void> => {
  writeFileSync(path, gzipSync(lines.join('\n')))
  return importZlib3FileMap(catalog, inventory, path, new AbortController().signal, progress)
}

describe('Z-Library 3 file map rows', () => {
  it('needs at least one release with a valid name, a valid hash and a unique timestamp', async () => {
    addReported(1)
    addRelease('b', 'annas_archive_data__aacid__zlib3_files__unknown.torrent')
    addRelease('B', releaseName(OTHER_STAMP))
    addRelease('c', releaseName(STAMP))
    addRelease('d', releaseName(STAMP, OTHER_STAMP))
    await expect(run([HEADER, row(1)])).rejects.toThrow('no unique Z-Library 3 book releases')
  })

  it('needs imported Z-Library 3 records first', async () => {
    addRelease('b', releaseName(STAMP))
    await expect(run([HEADER, row(1)])).rejects.toThrow('Import the Z-Library 3 expansion')
    addReported()
    await expect(run([HEADER, row(1)])).rejects.toThrow('Import the Z-Library 3 expansion')
  })

  it.each(['aacid,primary_id,md5', HEADER.replace('md5', 'sha1')])(
    'rejects the header %s',
    async (header) => {
      addRelease('b', releaseName(STAMP))
      addReported(1)
      await expect(run([header])).rejects.toThrow('header is unsupported')
    }
  )

  it('links only known books with a consistent row and reports progress per batch', async () => {
    addRelease('b', releaseName(STAMP))
    addReported(1, 2, 3, 501)
    const rows = Array.from({ length: 501 }, (_, index) => row(index + 1))
    rows[1] = row(2, 999)
    rows[2] = row(3, 3, OTHER_STAMP)
    const progress = vi.fn()
    await run([HEADER, ...rows], progress)
    expect(progress.mock.calls).toEqual([[500], [501]])
    expect(catalog.prepare('SELECT book_id FROM zlib3_file_links ORDER BY book_id').pluck().all()).toEqual([
      'zlib3:1',
      'zlib3:501'
    ])
    expect(getZlib3FileMapping(catalog, 'zlib3:501')).toEqual({
      md5,
      filename: fileName(501),
      name: releaseName(STAMP),
      btih: 'b'.repeat(40)
    })
    expect(catalog.prepare('SELECT count(*) FROM zlib3_file_work').pluck().get()).toBe(0)
  })
})
