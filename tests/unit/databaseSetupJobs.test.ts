// @vitest-environment node
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { STARTER_INPUTS, ZLIB3_INPUTS } from '../../src/main/services/starter'
import { createSetupFixture, MIXED, type SetupFixture, type Torrent } from './helpers/databaseSetupFixture'

type Report = (bytes: number, totalBytes: number | null) => void

let fixture: SetupFixture
beforeEach(() => {
  fixture = createSetupFixture()
})
afterEach(() => {
  fixture.close()
})

const offline = async (): Promise<never> => {
  throw new Error('offline')
}
const manifests = (...torrents: Torrent[]) =>
  vi.fn(async (btih: string, _folder: string, _signal: AbortSignal, report?: Report) => {
    report?.(5, null)
    report?.(5, 10)
    return torrents.find((torrent) => torrent.btih === btih)!.path
  })

describe('setup jobs', () => {
  it('runs one job at a time and resolves a paused job without a result', async () => {
    const fetchInventory = vi.fn(async (_folder: string, signal: AbortSignal) => {
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
      return { path: 'unused', source: 'live' as const }
    })
    const setup = fixture.setup({ fetchInventory })
    const job = setup.fetchInventory()
    expect(() => setup.prepare()).toThrow('already running')
    await vi.waitFor(() => expect(setup.overview().progress).toMatchObject({ phase: 'inventory' }))
    expect(setup.running).toBe(true)
    await setup.pause()
    expect(await job).toBeNull()
    expect(setup.running).toBe(false)
    expect(fixture.updates.at(-1)).toBeNull()
  })

  it('finishes pausing even if the final notification fails', async () => {
    const path = fixture.inventoryFile([fixture.torrent('book', { book: 1 })])
    const setup = fixture.setup({ fetchInventory: async () => ({ path, source: 'live' }) }, (update) => {
      if (!update) throw new Error('window closed')
    })
    const failure = expect(setup.fetchInventory()).rejects.toThrow('window closed')
    await expect(setup.pause()).resolves.toBeUndefined()
    await failure
    expect(setup.running).toBe(false)
  })
})

describe('preparing metadata sources', () => {
  it('loads the inventory only when it is empty and accepts one without metadata', async () => {
    const path = fixture.inventoryFile([fixture.torrent('book', { book: 1 })], false)
    const fetchInventory = vi.fn(async (_folder: string, _signal: AbortSignal, report?: Report) => {
      report?.(7, null)
      return { path, source: 'live' as const }
    })
    const setup = fixture.setup({ fetchInventory, fetchManifest: offline })
    for (let i = 0; i < 2; i++)
      expect(await setup.prepare()).toMatchObject({ shards: [], running: false, prepareFailures: 0 })
    expect(fetchInventory).toHaveBeenCalledTimes(1)
    expect(fixture.updates).toContainEqual(
      expect.objectContaining({ phase: 'inventory', bytes: 7, totalBytes: undefined })
    )
  })

  it('reports the first error when no manifest can be loaded, but tolerates single failures', async () => {
    const first = fixture.torrent('aarecords__0.jsonl', { 'aarecords__0.jsonl': 10 })
    const second = fixture.torrent('aarecords__1.jsonl', { 'aarecords__1.jsonl': 10 })
    fixture.release(first)
    fixture.release(second)
    await expect(fixture.setup({ fetchManifest: offline }).prepare()).rejects.toThrow('offline')
    const load = manifests(first)
    const result = await fixture.setup({ fetchManifest: load }).prepare()
    expect(load).toHaveBeenCalledTimes(2)
    expect(result).toMatchObject({ prepareFailures: 1, shards: [{ btih: first.btih, index: 1 }] })
  })

  it('explains that an inspected manifest has no supported file', async () => {
    const torrent = fixture.torrent(MIXED, { 'covers.jpg': 10, 'notes.txt': 10 })
    fixture.release(torrent, true, null)
    const fetchManifest = manifests(torrent)
    const setup = fixture.setup({ fetchManifest })
    await expect(setup.prepare()).rejects.toThrow('contains no supported book shards')
    expect(fetchManifest.mock.calls[0]).toHaveLength(5)
    expect((fetchManifest.mock.calls[0] as unknown[])[4]).toBeUndefined()
    expect(setup.overview().sources).toMatchObject([
      {
        inspected: true,
        fileCount: 2,
        reason: expect.stringContaining('no uniquely supported metadata file')
      }
    ])
    const progress = fixture.updates.filter((update) => update?.phase === 'manifest')
    expect(progress.map((update) => [update?.bytes, update?.totalBytes])).toEqual([
      [undefined, undefined],
      [5, undefined],
      [5, 10]
    ])
  })

  it('offers only the file that an independent release is named after', () => {
    const torrent = fixture.torrent('aarecords__0.jsonl', {
      'aarecords__1.jsonl': 10,
      'aarecords__0.jsonl': 20
    })
    fixture.release(torrent)
    fixture.index(torrent)
    expect(fixture.setup().overview().shards).toMatchObject([
      { index: 2, name: 'aarecords__0.jsonl', size: 20 }
    ])
  })

  it('withdraws a file map as soon as the inventory lists another part of it', () => {
    const base = 'allthethings.annas_archive_meta__aacid__zlib3_files'
    const [map, part] = ['00000', '00001'].map((n) => {
      const name = `${base}.${n}.dat.gz`
      return fixture.torrent(name, { [name]: 10 })
    })
    fixture.release(map)
    fixture.index(map)
    const setup = fixture.setup()
    expect(setup.overview().shards).toMatchObject([{ btih: map.btih }])
    fixture.release(part)
    expect(setup.overview().shards).toEqual([])
  })

  it('replaces a missing or changed local manifest with a verified copy', async () => {
    const torrent = fixture.torrent('book', { book: 1 })
    fixture.release(torrent)
    const fetchManifest = manifests(torrent)
    const setup = fixture.setup({ fetchManifest })
    await setup.fetchManifest(torrent.btih)
    const move = fixture.inventory.prepare('UPDATE manifest_locations SET path = ?')
    move.run(join(fixture.directory, 'missing.torrent'))
    expect(await setup.fetchManifest(torrent.btih)).toEqual({ count: 1 })
    expect(fetchManifest).toHaveBeenCalledTimes(2)
    const changed = join(fixture.directory, 'changed.torrent')
    writeFileSync(changed, 'not a torrent')
    move.run(changed)
    expect(await setup.fetchManifest(torrent.btih)).toEqual({ count: 1 })
    expect(fetchManifest).toHaveBeenCalledTimes(3)
  })
})

describe('local manifest folders', () => {
  let folder: string
  let local: string[]
  beforeEach(() => {
    folder = join(fixture.directory, 'manifests')
    mkdirSync(folder)
    local = ['a', 'b'].map((name) => {
      const path = join(folder, `${name}.torrent`)
      const info = `d6:lengthi1e4:name1:${name}12:piece lengthi16384e6:pieces20:${'p'.repeat(20)}e`
      writeFileSync(path, `d4:info${info}e`)
      return path
    })
    writeFileSync(join(folder, 'broken.torrent'), 'not a torrent')
  })
  const indexed = (): unknown =>
    fixture.inventory.prepare('SELECT path FROM manifest_locations').pluck().all()

  it('adds and indexes every readable manifest', async () => {
    const setup = fixture.setup()
    const counts = { count: 2, skipped: 1, indexed: 2, failed: 0, paused: false }
    expect(await setup.generateInventory(folder)).toEqual(counts)
    expect(indexed()).toEqual(local)
    expect(fixture.updates).toContainEqual({
      phase: 'scan',
      name: 'Local torrent manifests',
      completed: 3,
      total: 3
    })
  })

  it('counts a manifest that disappears before it is indexed', async () => {
    const setup = fixture.setup({}, (update) => {
      if (update?.phase === 'manifest' && update.completed === 1) rmSync(local[1])
    })
    expect(await setup.generateInventory(folder)).toMatchObject({ indexed: 1, failed: 1, paused: false })
    expect(indexed()).toEqual([local[0]])
  })

  it('keeps what was indexed before it is paused', async () => {
    const setup = fixture.setup({}, (update) => {
      if (update?.phase === 'manifest') void setup.pause()
    })
    expect(await setup.generateInventory(folder)).toMatchObject({
      count: 2,
      indexed: 1,
      failed: 0,
      paused: true
    })
    expect(indexed()).toEqual([local[0]])
  })
})

describe('starter profiles', () => {
  const downloadStarter = async (
    _id: string,
    _folder: string,
    _signal: AbortSignal,
    report?: Report
  ): Promise<string> => {
    report?.(1, null)
    report?.(1, 2)
    return 'input'
  }
  const importStarter = async (...args: unknown[]): Promise<{ records: number; inserted: number }> => {
    ;(args[4] as (records: number) => void)(3)
    return { records: 3, inserted: 3 }
  }

  it('builds the optional profile separately and reports a failed manifest sync', async () => {
    const setup = fixture.setup({
      downloadStarter,
      importStarter,
      fetchInventory: offline,
      importReserve: 0n
    })
    expect(await setup.buildStarter('zlibrary3', true)).toEqual({
      completed: ZLIB3_INPUTS.length,
      skipped: 0,
      paused: false,
      manifestError: true
    })
    const stage = {
      profile: 'zlibrary3',
      name: ZLIB3_INPUTS[0].name,
      completed: 0,
      total: ZLIB3_INPUTS.length
    }
    for (const update of [
      { ...stage, phase: 'download', bytes: 1, totalBytes: undefined },
      { ...stage, phase: 'download', bytes: 1, totalBytes: 2 },
      { ...stage, phase: 'import', records: 3 }
    ])
      expect(fixture.updates).toContainEqual(update)
    expect(setup.starterStatus('zlibrary3').completed).toBe(ZLIB3_INPUTS.length)
    expect(setup.starterStatus('starter')).toEqual({ completed: 0, total: STARTER_INPUTS.length })
  })

  it('continues the manifest sync until all stored books are searched', async () => {
    const torrent = fixture.torrent('hinted', { hinted: 1 })
    fixture.release(torrent, false)
    const insert = fixture.catalog.prepare("INSERT INTO books VALUES (?, '', '', '', '', '', '', ?)")
    fixture.catalog.transaction(() => {
      for (let i = 0; i < 300; i++) insert.run(`book-${i}`, '[]')
      insert.run('last', JSON.stringify([torrent.name]))
    })()
    const fetchManifest = manifests(torrent)
    const setup = fixture.setup({ downloadStarter, importStarter, fetchManifest, importReserve: 0n })
    expect(await setup.syncBookManifests()).toMatchObject({ indexed: 0, discoveryPending: true })
    fixture.catalog.exec('UPDATE book_manifest_scan_v2 SET book_row = 0')
    expect(await setup.buildStarter('zlibrary3', true)).toMatchObject({
      manifests: { indexed: 1, failed: 0, paused: false, discoveryPending: false }
    })
    expect(fetchManifest).toHaveBeenCalledTimes(1)
  })

  it('skips completed inputs and does not call a paused manifest sync an error', async () => {
    const done = fixture.setup({ downloadStarter, importStarter, importReserve: 0n })
    await done.buildStarter('zlibrary3', false)
    const setup = fixture.setup({
      downloadStarter: offline,
      fetchInventory: async () => {
        void setup.pause()
        throw new Error('stopped')
      }
    })
    expect(await setup.buildStarter('zlibrary3', true)).toEqual({
      completed: 0,
      skipped: ZLIB3_INPUTS.length,
      paused: true
    })
  })

  it('reports a failed download and does not write into a linked folder', async () => {
    const setup = fixture.setup({ downloadStarter: offline, importReserve: 0n })
    await expect(setup.buildStarter('starter', false)).rejects.toThrow('offline')
    expect(setup.starterStatus('starter').completed).toBe(0)
    const starter = join(fixture.directory, 'setup-cache', 'starter')
    rmSync(starter, { recursive: true })
    symlinkSync(fixture.directory, starter, 'junction')
    await expect(setup.buildStarter('starter', false)).rejects.toThrow('not a regular directory')
  })
})

describe('manifests of one book', () => {
  const bookId = 'zlib3:42'
  const archive = 'annas_archive_data__aacid__zlib3_files__20230808T051503Z--20230808T051504Z'
  let hinted: Torrent
  let linked: Torrent

  beforeEach(() => {
    hinted = fixture.torrent('hinted', { hinted: 1 })
    linked = fixture.torrent(archive, { linked: 1 })
    fixture.release(hinted, false)
    fixture.catalog.exec(`CREATE TABLE zlib3_reported_hashes (book_id, md5);
      CREATE TABLE zlib3_file_links (book_id, md5, filename, name, btih)`)
    fixture.catalog
      .prepare('INSERT INTO zlib3_file_links VALUES (?, ?, ?, ?, ?)')
      .run(bookId, 'a'.repeat(32), 'linked', linked.name, linked.btih)
  })
  const addBook = (...torrents: Torrent[]): void => {
    const paths = JSON.stringify(torrents.map(({ name }) => ({ torrent_path: name })))
    fixture.catalog.prepare("INSERT INTO books VALUES (?, '', '', '', '', '', '', ?)").run(bookId, paths)
  }
  const result = { indexed: 0, failed: 0, paused: false, discoveryPending: false }

  it('indexes both the hinted and the linked release once', async () => {
    addBook(hinted)
    fixture.release(linked, false)
    const fetchManifest = manifests(hinted, linked)
    const setup = fixture.setup({ fetchManifest })
    expect(await setup.syncBookManifests(bookId)).toEqual({ ...result, indexed: 2 })
    expect(fetchManifest.mock.calls.map(([btih]) => btih)).toEqual([hinted.btih, linked.btih])
    expect(await setup.syncBookManifests(bookId)).toEqual(result)
    expect(fetchManifest).toHaveBeenCalledTimes(2)
  })

  it('does not load a linked release twice when a hint names it as well', async () => {
    addBook(linked)
    fixture.release(linked, false)
    const fetchManifest = manifests(linked)
    expect(await fixture.setup({ fetchManifest }).syncBookManifests(bookId)).toEqual({
      ...result,
      indexed: 1
    })
  })

  it('ignores a linked release that is not in the inventory and counts failures', async () => {
    addBook(hinted)
    const setup = fixture.setup({ fetchManifest: offline })
    expect(await setup.syncBookManifests(bookId)).toEqual({
      ...result,
      failed: 1,
      manifestWarning: 'offline'
    })
  })

  it('stops before the next release when it is paused', async () => {
    addBook(hinted)
    fixture.release(linked, false)
    const fetchManifest = vi.fn(async () => {
      void setup.pause()
      throw new Error('stopped')
    })
    const setup = fixture.setup({ fetchManifest })
    expect(await setup.syncBookManifests(bookId)).toEqual({ ...result, paused: true })
    expect(fetchManifest).toHaveBeenCalledTimes(1)
  })
})
