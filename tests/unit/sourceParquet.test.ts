// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DuckDBConnection, DuckDBInstance, DuckDBResult } from '@duckdb/node-api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openCatalog } from '../../src/main/services/catalog'
import { withSourceInput, type SourceInputFile } from '../../src/main/services/sourceInputFile'
import { readSourceParquet } from '../../src/main/services/sourceParquet'
import { importSourceFile } from '../../src/main/services/sourceRecords'

const MAX_BYTES = 64 * 1024 * 1024
const signal = (): AbortSignal => new AbortController().signal

let root: string, path: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'book-haven-parquet-'))
  path = join(root, 'records.parquet')
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

async function writeParquet(select: string): Promise<void> {
  const instance = await DuckDBInstance.create(':memory:')
  const connection = await instance.connect()
  try {
    await connection.run(`COPY (${select}) TO '${path.replaceAll("'", "''")}' (FORMAT PARQUET)`)
  } finally {
    connection.closeSync()
    instance.closeSync()
  }
}

const starter = (extra = ''): string =>
  `SELECT ' Title ' AS title, NULL::VARCHAR AS author, 1999 AS year, 'en' AS language, 'pdf' AS extension,
    '${'a'.repeat(32)}' AS md5, 42 AS zlibrary_id${extra}`

async function readRows(projection: 'starter' | 'zlib3', from = path): Promise<unknown[][]> {
  return withSourceInput(from, MAX_BYTES, signal(), async (file) => {
    const rows: unknown[][] = []
    for await (const row of readSourceParquet(file, projection, signal())) rows.push(row)
    return rows
  })
}

describe('Parquet sources', () => {
  it.each([
    ['with torrent names', ", 'pilimi-zlib-1.torrent' AS pilimi_torrent", 'pilimi-zlib-1.torrent'],
    ['without a torrent column', '', null]
  ])('reads the starter projection %s', async (_label, extra, torrent) => {
    await writeParquet(starter(extra))
    await expect(readRows('starter')).resolves.toEqual([
      ['Title', '', '1999', 'en', 'pdf', 'a'.repeat(32), '42', torrent]
    ])
  })

  it.each(['records.csv', 'records[1].parquet'])(
    'rejects the path %s before opening it as Parquet',
    async (name) => {
      const other = join(root, name)
      writeFileSync(other, 'x')
      await expect(readRows('starter', other)).rejects.toThrow('Select a local .parquet file')
    }
  )

  // Windows cannot store these names, so the reader gets the path directly.
  it.each(['records*.parquet', 'records?.parquet'])('rejects the wildcard path %s', async (name) => {
    const check = vi.fn()
    const file = { path: join(root, name), check } as unknown as SourceInputFile
    await expect(readSourceParquet(file, 'starter', signal()).next()).rejects.toThrow(
      'Select a local .parquet file'
    )
    expect(check).not.toHaveBeenCalled()
  })

  it('reports a Parquet file without the expected columns', async () => {
    await writeParquet('SELECT 1 AS unrelated')
    await expect(readRows('zlib3')).rejects.toThrow(/aacid/)
  })

  it('refuses a result that DuckDB did not stream', async () => {
    await writeParquet(starter())
    vi.spyOn(DuckDBResult.prototype, 'isStreaming', 'get').mockReturnValue(false)
    await expect(readRows('starter')).rejects.toThrow('did not provide a streaming result')
  })

  it('interrupts the query and reports the reason when it is cancelled', async () => {
    await writeParquet(`${starter()} FROM range(10)`)
    const interrupt = vi.spyOn(DuckDBConnection.prototype, 'interrupt')
    const controller = new AbortController()
    const reason = new Error('cancelled by the user')
    const rows: unknown[][] = []
    await expect(
      withSourceInput(path, MAX_BYTES, signal(), async (file) => {
        for await (const row of readSourceParquet(file, 'starter', controller.signal)) {
          rows.push(row)
          controller.abort(reason)
        }
      })
    ).rejects.toBe(reason)
    expect(rows).toHaveLength(1)
    expect(interrupt).toHaveBeenCalledOnce()
  })

  it('imports Z-Library 3 rows without ISBNs', async () => {
    await writeParquet(`SELECT 'aacid__zlib3_records__1' AS aacid, {'zlibrary_id': 7, 'title': 'No ISBN',
      'author': 'Ada', 'year': NULL, 'language': 'en', 'extension': 'epub', 'md5_reported': NULL,
      'isbns': NULL::VARCHAR[]} AS metadata`)
    const db = openCatalog(':memory:')
    try {
      await expect(importSourceFile(db, 'zlib3-parquet', path, signal())).resolves.toEqual({
        records: 1,
        inserted: 1
      })
      expect(db.prepare('SELECT id, title, year, isbn FROM books').all()).toEqual([
        { id: 'zlib3:7', title: 'No ISBN', year: '', isbn: '' }
      ])
      expect(db.prepare('SELECT * FROM zlib3_reported_hashes').all()).toEqual([])
    } finally {
      db.close()
    }
  })
})
