// @vitest-environment node
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { openCatalog } from '../../src/main/services/catalog'
import { DownloadQueue } from '../../src/main/services/downloads'
import { openInventory } from '../../src/main/services/inventory'
import { migrate, openDatabase } from '../../src/main/services/migrations'

const version = (db: Database.Database): unknown => db.pragma('user_version', { simple: true })

it('applies only pending steps and rolls a failed step back', () => {
  const db = new Database(':memory:')
  try {
    const first = (target: Database.Database): void => {
      target.exec('CREATE TABLE a (id)')
    }
    migrate(db, [first])
    expect(() =>
      migrate(db, [
        first,
        (target) => {
          target.exec('CREATE TABLE b (id)')
          throw new Error('broken step')
        }
      ])
    ).toThrow('broken step')
    expect(version(db)).toBe(1)
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual([{ name: 'a' }])
    migrate(db, [
      first,
      (target) => {
        target.exec('CREATE TABLE b (id)')
      }
    ])
    expect(version(db)).toBe(2)
    expect(() => migrate(db, [first])).toThrow('newer version')
  } finally {
    db.close()
  }
})

it('closes the database when it cannot be opened completely', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bh-migrate-'))
  const path = join(dir, 'broken.db')
  let opened: Database.Database | undefined
  try {
    expect(() =>
      openDatabase(path, [
        (db) => {
          opened = db
          throw new Error('broken step')
        }
      ])
    ).toThrow('broken step')
    expect(opened?.open).toBe(false)
    const db = openDatabase(path, [], 'FULL')
    expect(version(db)).toBe(0)
    expect(db.pragma('synchronous', { simple: true })).toBe(2)
    db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('adopts databases from before versioning without losing rows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bh-migrate-'))
  const catalogPath = join(dir, 'catalog.db'),
    databasePath = join(dir, 'downloads.db')
  const inventory = openInventory(':memory:')
  let catalog = openCatalog(catalogPath)
  try {
    catalog
      .prepare('INSERT INTO books VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('kept', 'Kept', '', '', '', '', '', '[]')
    catalog
      .prepare('INSERT INTO books VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('gutenberg:84', 'Frankenstein', '', '', '', '', '', '[]')
    catalog.pragma('user_version = 0')
    catalog.close()
    catalog = openCatalog(catalogPath)
    expect(version(catalog)).toBe(3)
    expect(catalog.prepare('SELECT id, format FROM books ORDER BY id').all()).toEqual([
      { id: 'gutenberg:84', format: 'epub' },
      { id: 'kept', format: '' }
    ])

    const legacy = new Database(databasePath)
    legacy.exec(`CREATE TABLE downloads (id TEXT PRIMARY KEY, book_id TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
      fileName TEXT NOT NULL, size INTEGER NOT NULL, status TEXT NOT NULL, error TEXT, btih TEXT NOT NULL, md5 TEXT NOT NULL, "index" INTEGER NOT NULL);
      INSERT INTO downloads VALUES ('job', 'kept', 'Kept', 'a.txt', 1, 'downloading', NULL, 'b', 'c', 1)`)
    legacy.close()
    const queue = new DownloadQueue({ catalog, inventory, databasePath, directory: dir })
    expect(queue.list()).toMatchObject([{ id: 'job', status: 'paused' }])
    await queue.stop()
  } finally {
    catalog.close()
    inventory.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
