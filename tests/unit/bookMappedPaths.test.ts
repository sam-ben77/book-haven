// @vitest-environment node
import type Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  catalogManifestScanPending,
  planBookManifests,
  planCatalogManifests,
  recordBookManifestHints
} from '../../src/main/services/bookManifestPlan'
import { resolveBookCandidates } from '../../src/main/services/bookResolver'
import { openCatalog } from '../../src/main/services/catalog'
import { openInventory } from '../../src/main/services/inventory'

const md5 = 'abcdef0123456789abcdef0123456789'
const btih = '1'.repeat(40)
const name = 'books.torrent'
const url = `https://annas-archive.gl/dyn/small_file/torrents/external/group/${name}`
const none = { candidates: [], ambiguous: false }
let catalog: Database.Database
let inventory: Database.Database

beforeEach(() => {
  catalog = openCatalog(':memory:')
  inventory = openInventory(':memory:')
  inventory.prepare("INSERT INTO releases VALUES (?, ?, 'group', 0, 100)").run(btih, name)
  inventory.prepare('INSERT INTO release_sources VALUES (?, ?, 0)').run(btih, url)
})
afterEach(() => {
  catalog.close()
  inventory.close()
})

function setPaths(paths: string): void {
  catalog.prepare("INSERT OR REPLACE INTO books VALUES (?, '', '', '', '', '', '', ?)").run(md5, paths)
}

const oversized = JSON.stringify([name, 'x'.repeat(1024 * 1024)])
const unusable = [
  ['malformed JSON', '[not json'],
  ['a value that is not a list', '{"torrent_path":"books.torrent"}'],
  ['more than 128 entries', JSON.stringify(Array.from({ length: 129 }, () => name))],
  ['more than 1 MiB of text', oversized]
] as const

describe('file lookup from stored release paths', () => {
  beforeEach(() => {
    inventory.exec(`CREATE TABLE manifest_files (btih, file_index, size, md5);
      CREATE TABLE manifest_paths (btih, file_index, path, basename);
      CREATE TABLE manifest_archives (btih, file_index, path)`)
  })
  const addFile = (index: number, path: string, hash: string | null): void => {
    inventory.prepare('INSERT INTO manifest_files VALUES (?, ?, 10, ?)').run(btih, index, hash)
    inventory.prepare('INSERT INTO manifest_paths VALUES (?, ?, ?, ?)').run(btih, index, path, path)
  }

  it.each(unusable)('finds nothing for %s', (_label, paths) => {
    addFile(1, 'file.epub', md5)
    setPaths(paths)
    expect(resolveBookCandidates(catalog, inventory, md5)).toEqual(none)
  })

  it('accepts a single release name and treats empty paths as unmapped', () => {
    addFile(1, 'file.epub', md5)
    for (const paths of [JSON.stringify(name), '']) {
      setPaths(paths)
      expect(resolveBookCandidates(catalog, inventory, md5)).toMatchObject({
        candidates: [{ btih, index: 1 }],
        ambiguous: false
      })
    }
  })

  it('refuses a named file whose filename carries a different hash', () => {
    addFile(1, 'other.epub', '0'.repeat(32))
    addFile(2, 'plain.epub', null)
    setPaths(JSON.stringify([{ torrent_path: name, file_level1: 'other.epub' }]))
    expect(resolveBookCandidates(catalog, inventory, md5)).toEqual(none)
    setPaths(JSON.stringify([{ torrent_path: name, file_level1: './plain.epub' }]))
    expect(resolveBookCandidates(catalog, inventory, md5).candidates).toMatchObject([{ index: 2 }])
  })

  it('maps archive members but refuses unsafe members and unsupported archives', () => {
    addFile(1, 'pack.zip', null)
    addFile(2, 'pack.rar', null)
    const archive = inventory.prepare('INSERT INTO manifest_archives VALUES (?, ?, ?)')
    archive.run(btih, 1, 'pack.zip')
    archive.run(btih, 2, 'pack.rar')
    const map = (file_level1: string, file_level2: string): void =>
      setPaths(JSON.stringify([{ torrent_path: name, file_level1, file_level2 }]))
    map('pack.zip', 'book.epub')
    expect(resolveBookCandidates(catalog, inventory, md5).candidates).toMatchObject([
      { index: 1, archivePath: 'pack.zip', member: 'book.epub' }
    ])
    for (const [path, member] of [
      ['pack.zip', '../book.epub'],
      ['pack.rar', 'book.epub'],
      ['../pack.zip', 'book.epub']
    ]) {
      map(path, member)
      expect(resolveBookCandidates(catalog, inventory, md5)).toEqual(none)
    }
  })
})

describe('manifest planning from stored release paths', () => {
  it.each(unusable)('plans nothing for %s', (_label, paths) => {
    setPaths(paths)
    expect(planBookManifests(catalog, inventory, md5)).toEqual([])
  })

  it('accepts a single release name', () => {
    setPaths(JSON.stringify(name))
    expect(planBookManifests(catalog, inventory, md5)).toEqual([{ btih, name, url }])
  })

  it('plans nothing for unusable limits or book IDs', () => {
    setPaths(JSON.stringify([name]))
    for (const limit of [0, -1, NaN, 1.5]) {
      expect(planBookManifests(catalog, inventory, md5, limit)).toEqual([])
      expect(planCatalogManifests(catalog, inventory, limit)).toEqual([])
    }
    expect(planBookManifests(catalog, inventory, '')).toEqual([])
    expect(planBookManifests(catalog, inventory, 'x'.repeat(10_001))).toEqual([])
    expect(planCatalogManifests(catalog, inventory, 1)).toEqual([{ btih, name, url }])
  })

  it('does not record hints whose collection or hash is malformed', () => {
    const record = (hint: object): void =>
      recordBookManifestHints(catalog, JSON.stringify([{ torrent_path: name, ...hint }]))
    record({ collection: 5 })
    record({ btih: ['a'] })
    recordBookManifestHints(catalog, '')
    expect(catalogManifestScanPending(catalog)).toBe(false)
    record({ collection: 'group', btih: btih.toUpperCase() })
    expect(catalog.prepare('SELECT * FROM book_scoped_manifest_hints').all()).toEqual([
      { name, collection: 'group', btih }
    ])
  })
})
