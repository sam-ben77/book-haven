// @vitest-environment node
import type Database from 'better-sqlite3'
import { constants, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { importCatalog, importCatalogResumable, openCatalog } from '../../src/main/services/catalog'

// Windows has neither of these open flags.
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>()
  return { ...actual, constants: { ...actual.constants, O_NOFOLLOW: undefined, O_NONBLOCK: undefined } }
})
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open) }
})

const record = (i: number): string =>
  JSON.stringify({ id: `id-${i}`, file_unified_data: { title_best: 'x'.repeat(1000) } }) + '\n'
const records = Array.from({ length: 200 }, (_, i) => record(i))
let directory: string
let path: string
let db: Database.Database

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'book-catalog-'))
  path = join(directory, 'records.jsonl')
  writeFileSync(path, records.join(''))
  db = openCatalog(':memory:')
})
afterEach(() => {
  db.close()
  rmSync(directory, { recursive: true, force: true })
  vi.mocked(open).mockClear()
})

describe('metadata file access', () => {
  it('opens the file read-only on systems without the additional safety flags', async () => {
    expect(await importCatalog(db, path)).toBe(200)
    expect(open).toHaveBeenCalledExactlyOnceWith(path, constants.O_RDONLY)
  })

  it('hides the system error of a file that cannot be opened and accepts a later attempt', async () => {
    vi.mocked(open).mockRejectedValueOnce(
      Object.assign(new Error('EACCES: private path'), { code: 'EACCES' })
    )
    await expect(importCatalog(db, path)).rejects.toThrow('Could not open the selected metadata file.')
    expect(await importCatalog(db, path)).toBe(200)
  })

  it('commits the records it has read when it is stopped in the middle of a batch', async () => {
    const controller = new AbortController()
    const openFile = vi.mocked(open).getMockImplementation()!
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      const handle = await openFile(...args)
      const read = handle.read.bind(handle) as (...input: unknown[]) => Promise<unknown>
      let reads = 0
      return Object.assign(handle, {
        read: (...input: unknown[]) => {
          if (++reads === 2) controller.abort()
          return read(...input)
        }
      })
    })
    const complete =
      records
        .join('')
        .slice(0, 64 * 1024)
        .split('\n').length - 1
    const committedBytes = records.slice(0, complete).join('').length
    expect(await importCatalogResumable(db, path, { signal: controller.signal })).toMatchObject({
      status: 'paused',
      inserted: complete,
      committedBytes
    })
    expect(await importCatalogResumable(db, path)).toMatchObject({ status: 'complete', inserted: 200 })
  })
})
