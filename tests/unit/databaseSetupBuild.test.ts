// @vitest-environment node
import { mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { lstat, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runAriaTorrent } from '../../src/main/services/bookTransfer'
import { searchCatalogPage } from '../../src/main/services/catalog'
import type { DatabaseSetup } from '../../src/main/services/databaseSetup'
import { metadataShardFileName } from '../../src/main/services/metadataTransfer'
import { SETUP_INVENTORY_URL } from '../../src/main/services/setupFetch'
import { STARTER_INPUTS } from '../../src/main/services/starter'
import type { MetadataShard } from '../../src/shared/metadataImport'
import {
  createSetupFixture,
  type Notify,
  RATES,
  type SetupDependencies,
  type SetupFixture,
  type Torrent
} from './helpers/databaseSetupFixture'

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return { ...actual, lstat: vi.fn(actual.lstat), statfs: vi.fn() }
})
vi.mock('../../src/main/services/bookTransfer', async (original) => ({
  ...(await original<typeof import('../../src/main/services/bookTransfer')>()),
  runAriaTorrent: vi.fn()
}))

const freeSpace = (bytes: bigint): void => {
  vi.mocked(statfs).mockResolvedValue({ bavail: bytes, bsize: 1n } as never)
}
const record = (id: string): string =>
  JSON.stringify({ _source: { id, file_unified_data: { title_best: `Fixture ${id}` } } }) + '\n'
const shardName = (n: number): string => `aarecords__${n}.jsonl`

let fixture: SetupFixture
let payloads: string
beforeEach(() => {
  fixture = createSetupFixture()
  payloads = join(fixture.directory, 'metadata', 'setup')
  freeSpace(1024n ** 5n)
})
afterEach(() => {
  fixture.close()
  vi.unstubAllGlobals()
  vi.mocked(runAriaTorrent).mockReset()
})

function indexed(name: string, contents: string | Buffer): Torrent {
  const torrent = fixture.torrent(name, { [name]: Buffer.byteLength(contents) })
  fixture.release(torrent)
  fixture.index(torrent)
  return torrent
}
const id = ({ btih }: Torrent): { btih: string; index: number } => ({ btih, index: 1 })
const file = (torrent: Torrent): string =>
  join(payloads, metadataShardFileName({ ...id(torrent), name: shardName(0), release: '', size: 1 }))
const downloader = (contents: string | Buffer) =>
  vi.fn(async (shard: MetadataShard, root: string) => {
    const fileName = metadataShardFileName(shard)
    writeFileSync(join(root, fileName), contents)
    return { fileName }
  })
const completed = (): unknown =>
  fixture.catalog.prepare('SELECT count(*) FROM setup_shards WHERE complete = 1').pluck().get()

describe('building with the built-in sources', () => {
  it('prepares, transfers and imports a shard with mocked HTTPS and torrent transfers', async () => {
    const contents = record('one')
    const torrent = fixture.torrent(shardName(0), { [shardName(0)]: contents.length })
    const inventory = readFileSync(fixture.inventoryFile([torrent]))
    const manifest = readFileSync(torrent.path)
    const fetched = vi.fn(
      async (url: string) => new Response(url === SETUP_INVENTORY_URL ? inventory : manifest)
    )
    vi.stubGlobal('fetch', fetched)
    const transfer = { bytes: 1, totalBytes: 2, percent: 50 }
    vi.mocked(runAriaTorrent).mockImplementation(async (...args) => {
      args[6]?.onProgress?.(transfer)
      writeFileSync(join(args[1], 'payload'), contents)
    })
    const setup = fixture.setup()
    expect(await setup.prepare()).toMatchObject({ prepareFailures: 0, shards: [{ btih: torrent.btih }] })
    expect(fetched.mock.calls.map(([url]) => url)).toEqual([SETUP_INVENTORY_URL, torrent.url])
    expect(await setup.build([id(torrent)])).toEqual({ completed: 1, skipped: 0, paused: false })
    expect(runAriaTorrent).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.any(String),
      1,
      expect.any(AbortSignal),
      false,
      RATES,
      expect.objectContaining({ longTransfer: true, resume: true })
    )
    expect(fixture.updates).toContainEqual({
      phase: 'download',
      name: shardName(0),
      completed: 0,
      total: 1,
      transfer
    })
    expect(searchCatalogPage(fixture.catalog, 'Fixture', 0).books).toMatchObject([{ id: 'one' }])
  })

  it('keeps the first starter input when the next download fails', async () => {
    const csv = gzipSync('Text#,Type,Title,Authors,Language\n7,Text,Starter sample,Ada,en\n')
    const fetched = vi.fn(async (url: string) =>
      url === STARTER_INPUTS[0].url ? new Response(csv) : new Response(null, { status: 503 })
    )
    vi.stubGlobal('fetch', fetched)
    const setup = fixture.setup()
    await expect(setup.buildStarter('starter', false)).rejects.toThrow('HTTP 503')
    expect(setup.starterStatus('starter').completed).toBe(1)
    expect(searchCatalogPage(fixture.catalog, 'Starter sample', 0).books).toMatchObject([
      { id: 'gutenberg:7' }
    ])
    expect(fixture.updates).toContainEqual(expect.objectContaining({ phase: 'import', records: 1 }))
  })
})

describe('free space', () => {
  it('names the space each step needs before it starts', async () => {
    freeSpace(1024n ** 3n - 1n)
    const download = downloader('')
    const setup = fixture.setup({ download, downloadStarter: download as never })
    await expect(setup.buildStarter('starter', false)).rejects.toThrow('Allow at least 11 GiB')
    await expect(setup.importSource('zlib3-records', 'missing.jsonl')).rejects.toThrow('Allow at least 1 GiB')
    const torrent = indexed(shardName(0), record('one'))
    await expect(setup.build([id(torrent)])).rejects.toThrow('Not enough space for this shard')
    expect(download).not.toHaveBeenCalled()
  })
})

describe('source tables', () => {
  it('requires imported Z-Library 3 records before it links their files', async () => {
    const md5 = 'c'.repeat(32)
    const btih = 'd'.repeat(40)
    const release = 'annas_archive_data__aacid__zlib3_files__20230808T051503Z--20230808T051504Z.torrent'
    fixture.inventory.prepare("INSERT INTO releases VALUES (?, ?, 'zlib', 0, 1)").run(btih, release)
    const filename = 'aacid__zlib3_files__20230808T051503Z__42__test'
    const map = gzipSync(`aacid,primary_id,md5,byte_offset,byte_length\n${filename},42,${md5},0,1\n`)
    const torrent = indexed('allthethings.annas_archive_meta__aacid__zlib3_files.00000.dat.gz', map)
    const download = downloader(map)
    const setup = fixture.setup({ download, importReserve: 0n })
    await expect(setup.build([id(torrent)])).rejects.toThrow('Import Z-Library 3 records before')
    expect(download).not.toHaveBeenCalled()

    const source = join(fixture.directory, 'records.jsonl')
    const metadata = {
      zlibrary_id: 42,
      title: 'Linked',
      author: 'Ada',
      year: '1999',
      language: 'en',
      extension: 'pdf',
      md5_reported: md5,
      isbns: []
    }
    const row = { aacid: 'aacid__zlib3_records__20230808T014342Z__42__test', metadata }
    writeFileSync(source, JSON.stringify(row) + '\n')
    expect(await setup.importSource('zlib3-records', source)).toEqual({ records: 1, inserted: 1 })
    expect(fixture.updates).toContainEqual(
      expect.objectContaining({ phase: 'import', name: 'records.jsonl', records: 1 })
    )
    expect(setup.overview().zlibrary3.mapReady).toBe(true)
    expect(await setup.build([id(torrent)])).toEqual({ completed: 1, skipped: 0, paused: false })
    expect(fixture.catalog.prepare('SELECT book_id, filename, btih FROM zlib3_file_links').all()).toEqual([
      { book_id: 'zlib3:42', filename, btih }
    ])
  })

  it('imports a nonfiction table under its own collection', async () => {
    const table = gzipSync(
      `ID,MD5,Title,Author,Year,Language,Extension\n1,${'e'.repeat(32)},Manual,A,2001,en,pdf\n`
    )
    const torrent = indexed('allthethings.libgenrs_updated.00000.dat.gz', table)
    await fixture.setup({ download: downloader(table), importReserve: 0n }).build([id(torrent)])
    expect(searchCatalogPage(fixture.catalog, 'Manual', 0).books).toMatchObject([
      { collections: ['LibGen.rs nonfiction'] }
    ])
  })
})

describe('interrupted shard builds', () => {
  const contents = record('one')
  const build = (deps: Partial<SetupDependencies>, notify?: Notify): DatabaseSetup =>
    fixture.setup({ download: downloader(contents), importReserve: 0n, ...deps }, notify)

  it('resumes a paused import from the downloaded file', async () => {
    const torrent = indexed(shardName(0), contents)
    const download = downloader(contents)
    const paused = build({ download }, (update) => {
      if (update?.phase === 'import') void paused.pause()
    })
    expect(await paused.build([id(torrent)])).toEqual({ completed: 0, skipped: 0, paused: true })
    expect(completed()).toBe(0)
    expect(await build({ download }).build([id(torrent)])).toEqual({
      completed: 1,
      skipped: 0,
      paused: false
    })
    expect(download).toHaveBeenCalledTimes(1)
    expect(completed()).toBe(1)
  })

  it('reports a shard that is missing after its download', async () => {
    const torrent = indexed(shardName(0), contents)
    const missing = build({ download: async () => ({ fileName: 'none' }) })
    await expect(missing.build([id(torrent)])).rejects.toThrow('The downloaded shard is missing.')
    // Remove the file at the moment its download is recorded.
    fixture.catalog.function('remove_payload', () => {
      rmSync(file(torrent))
      return null
    })
    fixture.catalog.exec(`CREATE TEMP TRIGGER removed AFTER INSERT ON setup_shards
      BEGIN SELECT remove_payload(); END`)
    await expect(build({}).build([id(torrent)])).rejects.toThrow('The downloaded shard is missing.')
    expect(completed()).toBe(0)
  })

  it('refuses an unexpected or unreadable cached file and a linked folder', async () => {
    const torrent = indexed(shardName(0), contents)
    const download = downloader(contents)
    const setup = build({ download })
    mkdirSync(payloads, { recursive: true })
    writeFileSync(file(torrent), 'short')
    await expect(setup.build([id(torrent)])).rejects.toThrow('not the expected regular file')
    rmSync(file(torrent))

    const actual = vi.mocked(lstat).getMockImplementation()!
    vi.mocked(lstat).mockImplementation((async (path: string, options: undefined) => {
      if (path === file(torrent)) throw Object.assign(new Error('EACCES: denied'), { code: 'EACCES' })
      return actual(path, options)
    }) as typeof lstat)
    try {
      await expect(setup.build([id(torrent)])).rejects.toThrow('EACCES')
    } finally {
      vi.mocked(lstat).mockImplementation(actual)
    }

    rmSync(payloads, { recursive: true })
    symlinkSync(fixture.directory, payloads, 'junction')
    await expect(setup.build([id(torrent)])).rejects.toThrow('not a regular directory')
    expect(download).not.toHaveBeenCalled()
  })

  it('stops when a later shard no longer matches its manifest', async () => {
    const torrents = [0, 1].map((n) => indexed(shardName(n), contents))
    const download = downloader(contents)
    const setup = build({
      download: async (...args: Parameters<typeof download>) => {
        fixture.inventory.prepare('UPDATE manifest_files SET size = 1 WHERE btih = ?').run(torrents[1].btih)
        return download(...args)
      }
    })
    await expect(setup.build(torrents.map(id))).rejects.toThrow('no longer matches its indexed manifest')
    expect(download).toHaveBeenCalledTimes(1)
    expect(completed()).toBe(1)
  })

  it('does not complete a shard whose file changes at the end of its import', async () => {
    const torrent = indexed(shardName(0), contents)
    const setup = build({}, (update) => {
      if (update?.phase === 'import' && update.records) utimesSync(file(torrent), 1, 1)
    })
    await expect(setup.build([id(torrent)])).rejects.toThrow('changed during import')
    expect(completed()).toBe(0)
  })
})
