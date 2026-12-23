// @vitest-environment node
import type Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openInventory } from '../../src/main/services/inventory'
import {
  createReleaseBinder,
  createReleaseLookup,
  validReleasePath,
  type ReleaseHint
} from '../../src/main/services/releaseLookup'
import { SETUP_MANIFEST_ORIGIN } from '../../src/main/services/setupFetch'

const file = 'books.torrent'
const scoped = `external/fiction/${file}`
const hash = (digit: string): string => digit.repeat(40)
interface Source {
  name?: string
  group?: string
  url?: string
  obsolete?: boolean
  metadata?: boolean
}

let db: Database.Database
beforeEach(() => {
  db = openInventory(':memory:')
})
afterEach(() => db.close())

function add(btih: string, { name = file, group = 'fiction', url, obsolete, metadata }: Source = {}): void {
  db.prepare('INSERT INTO releases VALUES (?, ?, ?, ?, 1)').run(btih, name, group, Number(!!metadata))
  db.prepare('INSERT INTO release_sources VALUES (?, ?, ?)').run(btih, url ?? null, Number(!!obsolete))
}
const find = (torrent_path: string, hint: Partial<ReleaseHint> = {}): string | undefined =>
  createReleaseLookup(db)({ torrent_path, ...hint })?.btih

describe('release paths', () => {
  it.each(['a.torrent', 'group/a.torrent', 'external/group/a b.torrent'])('accepts %s', (path) => {
    expect(validReleasePath(path)).toBe(true)
  })
  it.each([
    'a.zip',
    '../a.torrent',
    './a.torrent',
    '/a.torrent',
    'a//b.torrent',
    'a?.torrent',
    'c:\\a.torrent'
  ])('rejects %s', (path) => {
    add(hash('a'), { name: path })
    expect(validReleasePath(path)).toBe(false)
    expect(find(path)).toBeUndefined()
  })
  it('rejects overlong paths', () => {
    expect(validReleasePath(`${'a'.repeat(1024)}.torrent`)).toBe(false)
  })
})

describe('release lookup by file name', () => {
  it('finds a unique current release and respects the hinted collection and hash', () => {
    add(hash('a'))
    expect(find(file)).toBe(hash('a'))
    expect(find(file, { collection: 'fiction' })).toBe(hash('a'))
    expect(find(file, { btih: hash('a') })).toBe(hash('a'))
    expect(find(file, { collection: 'other' })).toBeUndefined()
    expect(find(file, { btih: hash('a'), collection: 'other' })).toBeUndefined()
    expect(find('other.torrent', { btih: hash('a') })).toBeUndefined()
    expect(find(file, { btih: hash('b') })).toBeUndefined()
  })

  it('ignores malformed hints', () => {
    add(hash('a'))
    expect(find(file, { collection: '' })).toBeUndefined()
    expect(find(file, { btih: 'A'.repeat(40) })).toBeUndefined()
    expect(find(`one/two/three/${file}`)).toBeUndefined()
  })

  it.each([{ obsolete: true }, { metadata: true }])('ignores a release with %j', (source) => {
    add(hash('a'), source)
    expect(find(file)).toBeUndefined()
    expect(find(file, { btih: hash('a') })).toBeUndefined()
  })

  it('needs a collection when the name is ambiguous', () => {
    add(hash('a'))
    add(hash('b'), { group: 'science' })
    expect(find(file)).toBeUndefined()
    expect(find(file, { collection: 'science' })).toBe(hash('b'))
    expect(find(`science/${file}`)).toBe(hash('b'))
    expect(find(`science/${file}`, { collection: 'science' })).toBe(hash('b'))
  })

  it('does not let a collection folder contradict the hint', () => {
    add(hash('a'))
    expect(find(`fiction/${file}`, { btih: hash('a') })).toBe(hash('a'))
    expect(find('fiction/other.torrent', { btih: hash('a') })).toBeUndefined()
    expect(find(`science/${file}`, { btih: hash('a') })).toBeUndefined()
    expect(find(`fiction/${file}`, { collection: 'science' })).toBeUndefined()
  })
})

describe('release lookup by source path', () => {
  const url = SETUP_MANIFEST_ORIGIN + scoped
  const elsewhere = `${SETUP_MANIFEST_ORIGIN}external/fiction/elsewhere.torrent`

  it('matches the original URL and its archived copy', () => {
    add(hash('a'), { url })
    expect(find(scoped)).toBe(hash('a'))
    expect(find(scoped, { btih: hash('a') })).toBe(hash('a'))
    db.prepare('UPDATE release_sources SET url = ?').run(
      `https://web.archive.org/web/20261210000000id_/${url}`
    )
    expect(find(scoped)).toBe(hash('a'))
    expect(find(scoped, { btih: hash('b') })).toBeUndefined()
  })

  it('rejects ambiguous and unapproved source paths', () => {
    add(hash('a'), { url })
    add(hash('b'), { url })
    expect(find(scoped)).toBeUndefined()
    expect(find(`external/two words/${file}`, { btih: hash('a') })).toBeUndefined()
  })

  it('uses name and collection only for a release without a recorded URL', () => {
    add(hash('a'))
    expect(find(scoped, { btih: hash('a') })).toBe(hash('a'))
    expect(find(scoped, { collection: 'fiction' })).toBe(hash('a'))
    expect(find(scoped)).toBeUndefined()
    expect(find('external/fiction/other.torrent', { btih: hash('a') })).toBeUndefined()
    expect(find('external/fiction/other.torrent', { collection: 'fiction' })).toBeUndefined()
    expect(find(`external/science/${file}`, { btih: hash('a') })).toBeUndefined()
    db.prepare('UPDATE release_sources SET url = ?').run(elsewhere)
    expect(find(scoped, { btih: hash('a') })).toBeUndefined()
    expect(find(scoped, { collection: 'fiction' })).toBeUndefined()
  })
})

describe('release binding', () => {
  it('adds the current collection and hash and keeps unknown hints unchanged', () => {
    add(hash('a'))
    add(hash('b'), { name: 'loose.torrent', group: '' })
    const bind = createReleaseBinder(db)
    expect(bind({ torrent_path: file })).toEqual({
      torrent_path: file,
      collection: 'fiction',
      btih: hash('a')
    })
    expect(bind({ torrent_path: 'loose.torrent' })).toEqual({
      torrent_path: 'loose.torrent',
      collection: undefined,
      btih: hash('b')
    })
    const unknown = { torrent_path: 'unknown.torrent' }
    expect(bind(unknown)).toBe(unknown)
  })

  it('remembers results, but only for a bounded number of hints', () => {
    const bind = createReleaseBinder(db)
    const hint = { torrent_path: file }
    expect(bind(hint)).toBe(hint)
    add(hash('a'))
    for (let i = 1; i < 4096; i++) bind({ torrent_path: `${i}.torrent` })
    expect(bind(hint)).toBe(hint)
    bind({ torrent_path: 'one more.torrent' })
    expect(bind(hint)).toMatchObject({ btih: hash('a') })
  })
})
