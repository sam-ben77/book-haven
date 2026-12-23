// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  importInventory,
  openInventory,
  parseInventory,
  searchInventory
} from '../../src/main/services/inventory'

const release = {
  btih: 'a'.repeat(40),
  display_name: 'sample.torrent',
  group_name: 'books',
  is_metadata: false,
  data_size: 42
}
const encode = (value: unknown): Buffer => Buffer.from(JSON.stringify(value))

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'book-haven-inventory-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('inventory validation', () => {
  it('does not count structural characters inside escaped strings', () => {
    const name = 'quote " bracket ]]]] slash \\ .torrent'
    expect(parseInventory(encode([{ ...release, display_name: name }]))[0].display_name).toBe(name)
  })

  it.each([
    ['an empty file', Buffer.alloc(0), 'empty or exceeds 64 MiB'],
    ['an unbalanced closing bracket', Buffer.from(']'), 'Invalid inventory JSON.'],
    ['a non-array document', encode({}), 'non-empty array'],
    ['an empty array', encode([]), 'non-empty array'],
    ['a scalar record', encode([1]), 'Invalid inventory record.'],
    ['an array record', encode([[]]), 'Invalid inventory record.']
  ])('rejects %s', (_label, bytes, message) => {
    expect(() => parseInventory(bytes)).toThrow(message)
  })

  it('rejects more than eight million tokens before parsing them', () => {
    const bytes = Buffer.alloc(8_000_001, ',')
    bytes.write('[[')
    expect(() => parseInventory(bytes)).toThrow('too complex')
  })

  it.each([
    ['btih', 'z'.repeat(40)],
    ['btih', 'a'.repeat(39)],
    ['btih', 1],
    ['display_name', ' '],
    ['display_name', 'x'.repeat(1025)],
    ['display_name', 'a\0b'],
    ['group_name', null],
    ['group_name', 'x'.repeat(257)],
    ['group_name', '\0'],
    ['is_metadata', 0],
    ['data_size', '42'],
    ['data_size', 1.5],
    ['data_size', -1],
    ['partially_broken', 'no']
  ])('rejects a release with an invalid %s (%j)', (key, value) => {
    expect(() => parseInventory(encode([{ ...release, [key]: value }]))).toThrow('invalid release')
  })

  it('drops an unusable URL but keeps the release', () => {
    const rows = [
      { ...release, url: 'https://example.invalid/a.torrent' },
      { ...release, btih: 'b'.repeat(40), url: 'x'.repeat(4097) }
    ]
    expect(parseInventory(encode(rows)).map(({ url }) => url)).toEqual([
      'https://example.invalid/a.torrent',
      null
    ])
  })

  it('imports only non-empty regular files and leaves the current inventory in place otherwise', () => {
    const db = openInventory(':memory:')
    try {
      const path = join(root, 'inventory.json')
      writeFileSync(path, encode([release]))
      importInventory(db, path)
      expect(() => importInventory(db, root)).toThrow('regular inventory file')
      writeFileSync(path, '')
      expect(() => importInventory(db, path)).toThrow('empty or exceeds 64 MiB')
      expect(searchInventory(db, 'sample')).toHaveLength(1)
    } finally {
      db.close()
    }
  })

  it('refuses to combine a merge with a guided refresh', () => {
    const db = openInventory(':memory:')
    try {
      expect(() =>
        importInventory(db, join(root, 'unused.json'), { merge: true, retainLocalOnly: true })
      ).toThrow('either inventory merge or guided refresh')
    } finally {
      db.close()
    }
  })
})
