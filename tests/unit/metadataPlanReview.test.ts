// @vitest-environment node
import type Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openInventory } from '../../src/main/services/inventory'
import { planMetadata } from '../../src/main/services/metadataPlan'

const hash = (n: number): string => n.toString(16).padStart(40, '0')
const dump = (stem: string, start: string, end: string): string =>
  `annas_archive_meta__aacid__${stem}__${start}--${end}.jsonl.zst.torrent`
const start = '20240101T000000Z'
const end = '20260228T000000Z'

describe('metadata offered for review only', () => {
  let db: Database.Database
  beforeEach(() => {
    db = openInventory(':memory:')
  })
  afterEach(() => {
    db.close()
  })
  const add = (id: number, name: string, group: string, isMetadata = 1): void => {
    db.prepare('INSERT INTO releases VALUES (?, ?, ?, ?, 1)').run(hash(id), name, group, isMetadata)
  }

  it('describes a raw collection whose kind is unknown', () => {
    add(1, dump('new_library', start, end), 'other')
    expect(planMetadata(db)).toMatchObject([
      {
        collection: 'new_library',
        role: 'unknown',
        mode: 'review',
        reason: expect.stringMatching(/^Unverified/)
      }
    ])
  })

  it('does not let dumps with impossible or reversed dates supersede others', () => {
    const wide = dump('duxiu_records', '20230101T000000Z', '20269901T000000Z')
    add(1, dump('duxiu_records', start, end), 'duxiu')
    add(2, wide, 'duxiu')
    add(3, dump('duxiu_records', end, start), 'duxiu')
    expect(planMetadata(db).map(({ btih }) => btih)).toEqual([1, 2, 3].map(hash).sort(byName(db)))
    // The same unusable name twice is ambiguous, so neither copy is offered.
    add(4, wide, 'local', 0)
    expect(new Set(planMetadata(db).map(({ btih }) => btih))).toEqual(new Set([1, 3].map(hash)))
  })

  it('labels metadata without a group or a .torrent suffix as unclassified', () => {
    add(1, 'aarecords__0.json.gz', '')
    expect(planMetadata(db)).toMatchObject([
      { name: 'aarecords__0.json.gz', collection: 'Unclassified metadata', mode: 'review', role: 'unknown' }
    ])
  })

  it('lists a local raw file with an unrecognized layout unless its name is ambiguous', () => {
    const name = 'annas_archive_meta__aacid__custom.torrent'
    add(1, name, 'local', 0)
    expect(planMetadata(db)).toMatchObject([
      {
        btih: hash(1),
        mode: 'review',
        role: 'unknown',
        reason: expect.stringContaining('unrecognized release')
      }
    ])
    add(2, name, 'local', 0)
    expect(planMetadata(db)).toEqual([])
  })
})

function byName(db: Database.Database): (a: string, b: string) => number {
  const name = db.prepare('SELECT name FROM releases WHERE btih = ?').pluck()
  return (a, b) => String(name.get(a)).localeCompare(String(name.get(b)))
}
