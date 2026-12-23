// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createWorkService, type WorkOptions, type WorkService } from '../../src/main/workService'
import { setBundledAria2Directory } from '../../src/main/services/aria2'
import { runAriaTorrent } from '../../src/main/services/bookTransfer'
import { importCatalogResumable } from '../../src/main/services/catalog'
import { indexManifestDirectory } from '../../src/main/services/manifestBatch'
import { downloadMetadataShard, metadataShard } from '../../src/main/services/metadataTransfer'
import type { DownloadDependencies } from '../../src/main/services/downloads'
import type { ActivitySnapshot } from '../../src/shared/activity'
import type { SetupProgress } from '../../src/shared/databaseSetup'
import type { TransferSettings } from '../../src/shared/settings'

const fakes = vi.hoisted(() => ({
  downloads: {} as Record<string, ReturnType<typeof vi.fn>>,
  queue: undefined as unknown,
  setup: {} as Record<string, ReturnType<typeof vi.fn>>,
  setupDependencies: undefined as unknown,
  notify: undefined as unknown
}))
vi.mock('../../src/main/services/downloads', () => ({
  DownloadQueue: class {
    constructor(dependencies: unknown) {
      fakes.queue = dependencies
      Object.assign(this, fakes.downloads)
    }
  }
}))
vi.mock('../../src/main/services/databaseSetup', () => ({
  DatabaseSetup: class {
    constructor(dependencies: unknown, notify: unknown) {
      fakes.setupDependencies = dependencies
      fakes.notify = notify
      Object.assign(this, fakes.setup)
    }
  }
}))
vi.mock('../../src/main/services/aria2', () => ({ setBundledAria2Directory: vi.fn() }))
vi.mock('../../src/main/services/bookTransfer', () => ({ runAriaTorrent: vi.fn() }))
vi.mock('../../src/main/services/metadataTransfer', () => ({
  downloadMetadataShard: vi.fn(),
  listMetadataShards: vi.fn((_db: unknown, query: string) => [`shard for ${query}`]),
  metadataShard: vi.fn()
}))
vi.mock('../../src/main/services/manifestBatch', () => ({ indexManifestDirectory: vi.fn() }))
vi.mock('../../src/main/services/catalog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/services/catalog')>()
  return { ...actual, importCatalogResumable: vi.fn(actual.importCatalogResumable) }
})

const shuttingDown = 'Book Haven is shutting down.'
let directory: string
let options: WorkOptions
let service: WorkService
let snapshots: ActivitySnapshot[]
let open: boolean

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'bh-work-'))
  snapshots = []
  for (const name of ['list', 'enqueue', 'enqueueMany', 'pause', 'resume', 'remove', 'completedFile', 'pump'])
    fakes.downloads[name] = vi.fn((...args: unknown[]) => [name, ...args])
  fakes.downloads.summary = vi.fn(() => ({ active: 0, queued: 0, transfers: [] }))
  fakes.downloads.stop = vi.fn(async () => undefined)
  for (const name of ['overview', 'starterStatus', 'selectedShards'])
    fakes.setup[name] = vi.fn((...args: unknown[]) => [name, ...args])
  for (const name of [
    'generateInventory',
    'buildStarter',
    'syncBookManifests',
    'importSource',
    'fetchInventory',
    'fetchManifest',
    'prepare',
    'build'
  ])
    fakes.setup[name] = vi.fn(async (...args: unknown[]) => [name, ...args])
  fakes.setup.pause = vi.fn()
  options = {
    settings: {
      databaseDirectory: directory,
      downloadDirectory: join(directory, 'custom'),
      retryLimit: 1,
      downloadKiBps: 10,
      uploadKiBps: 5,
      concurrency: 2
    },
    defaultDownloadDirectory: join(directory, 'books'),
    bundledAria2Directory: '/bundled',
    bundledInventoryPath: join(directory, 'bundled-inventory.json')
  }
  service = createWorkService(options, (snapshot) => snapshots.push(snapshot))
  open = true
})
afterEach(async () => {
  if (open) await service.shutdown()
  vi.clearAllMocks()
  vi.mocked(downloadMetadataShard).mockReset()
  vi.mocked(metadataShard).mockReset()
  vi.mocked(indexManifestDirectory).mockReset()
  rmSync(directory, { recursive: true, force: true })
})

const latest = (): ActivitySnapshot => snapshots.at(-1)!

function writeRecords(name = 'records.jsonl'): string {
  const path = join(directory, name)
  const record = { _source: { id: 'md5:' + 'a'.repeat(32), file_unified_data: { title_best: 'Synthetic' } } }
  writeFileSync(path, JSON.stringify(record) + '\n')
  return path
}

function writeManifest(name: string): { path: string; hash: string } {
  const info = Buffer.concat([
    Buffer.from('d6:lengthi1e4:name5:a.txt12:piece lengthi16384e6:pieces20:'),
    createHash('sha1').update('x').digest(),
    Buffer.from('e')
  ])
  const hash = createHash('sha1').update(info).digest('hex')
  const path = join(directory, name.replace('HASH', hash))
  writeFileSync(path, Buffer.concat([Buffer.from('d4:info'), info, Buffer.from('e')]))
  return { path, hash }
}

function writeInventory(...releases: { btih: string; name: string }[]): string {
  const path = join(directory, 'inventory.json')
  const records = releases.map(({ btih, name }) => ({
    btih,
    display_name: name,
    group_name: 'test',
    is_metadata: false,
    data_size: 1
  }))
  writeFileSync(path, JSON.stringify(records))
  return path
}

describe('databases and simple calls', () => {
  it('opens empty databases in the chosen folder and passes the bundled tools on', () => {
    expect(service.ready()).toBe(true)
    expect(service.catalogCount()).toBe(0)
    expect(service.inventoryCount()).toBe(0)
    expect(service.catalogCollections()).toEqual([])
    expect(setBundledAria2Directory).toHaveBeenCalledWith('/bundled')
    expect(fakes.setupDependencies).toMatchObject({ bundledInventoryPath: options.bundledInventoryPath })
    expect(fakes.queue).toMatchObject({
      databasePath: join(directory, 'downloads.db'),
      directory: options.defaultDownloadDirectory
    })
  })

  it('imports a catalog and manages its books in the library', async () => {
    const result = await service.catalogImport(writeRecords(), false)
    expect(result).toMatchObject({ status: 'complete', inserted: 1 })
    expect(service.catalogCount()).toBe(1)
    const [id] = service.downloadMatchingIds('synthetic', {})
    expect(id).toMatch(/a{32}$/)
    expect(service.libraryAdd(id)).toBe(true)
    expect(service.libraryAdd(id)).toBe(false)
    expect(service.libraryRemove(id)).toBe(true)
    expect(service.libraryAddMany([id])).toBe(1)
    expect(service.libraryRemoveMany([id])).toBe(1)
    expect(service.catalogResolve(id)).toEqual({ candidates: [], ambiguous: false })
    expect(latest()).toMatchObject({
      current: null,
      recent: [{ title: 'Import book metadata', state: 'complete', progress: { kind: 'import' } }]
    })
  })

  it('forwards download and setup reads to their services', () => {
    expect(service.downloadsList()).toEqual(['list'])
    expect(service.downloadsEnqueue('a')).toEqual(['enqueue', 'a'])
    expect(service.downloadsEnqueueMany(['a'])).toEqual(['enqueueMany', ['a']])
    expect(service.downloadsPause('a')).toEqual(['pause', 'a'])
    expect(service.downloadsResume('a')).toEqual(['resume', 'a'])
    expect(service.downloadsRemove('a')).toEqual(['remove', 'a'])
    expect(service.downloadsFile('a')).toEqual(['completedFile', 'a'])
    expect(service.setupOverview()).toEqual(['overview'])
    expect(service.starterStatus('starter')).toEqual(['starterStatus', 'starter'])
    expect(service.selectedShards([])).toEqual(['selectedShards', []])
    expect(service.metadataShards('x')).toEqual(['shard for x'])
  })

  it('applies new settings to downloads and setup without a restart', () => {
    const queue = fakes.queue as DownloadDependencies
    const { rates } = fakes.setupDependencies as { rates: () => TransferSettings }
    expect(queue.settings?.()).toBe(options.settings)
    const next = { ...options.settings, concurrency: 4 }
    service.settingsChanged(next)
    expect(queue.settings?.()).toBe(next)
    expect(rates()).toBe(next)
    expect(fakes.downloads.pump).toHaveBeenCalledTimes(1)
  })
})

describe('download activity', () => {
  it('publishes queue changes with percentages and forgets finished transfers', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    try {
      const queue = fakes.queue as DownloadDependencies
      const settle = (): ActivitySnapshot['downloads'] => {
        vi.runAllTimers()
        return latest().downloads
      }
      const transfer = { id: 'a', title: 'A' }
      fakes.downloads.summary.mockReturnValue({ active: 1, queued: 3, transfers: [transfer] })
      queue.onChanged?.(9)
      expect(settle()).toEqual({
        active: 1,
        queued: 3,
        revision: 9,
        transfers: [{ ...transfer, percent: undefined }]
      })
      queue.onProgress?.('a', 40)
      expect(settle().transfers).toEqual([{ ...transfer, percent: 40 }])
      const published = snapshots.length
      queue.onProgress?.('a', 40)
      vi.runAllTimers()
      expect(snapshots).toHaveLength(published)
      queue.onProgress?.('a', undefined)
      queue.onChanged?.(10)
      expect(settle()).toMatchObject({ revision: 10, transfers: [{ ...transfer, percent: undefined }] })
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('setup jobs', () => {
  it.each([
    ['setupGenerate', ['/m'], 'generateInventory', 'Generate inventory from manifests'],
    ['setupStarter', ['starter', true], 'buildStarter', 'Build Starter Index'],
    ['setupStarter', ['zlibrary3', false], 'buildStarter', 'Add Z-Library 3 Shard'],
    ['setupBookManifests', ['a'], 'syncBookManifests', 'Sync catalog torrent manifests'],
    ['setupSource', ['zlib3-records', '/f'], 'importSource', 'Import local source file'],
    ['setupInventory', [], 'fetchInventory', 'Download inventory'],
    ['setupManifest', ['h'], 'fetchManifest', 'Check torrent file'],
    ['setupPrepare', [], 'prepare', 'Prepare metadata sources'],
    ['setupBuild', [[]], 'build', 'Download and import metadata']
  ] as const)('%s %j runs as one named job', async (method, args, target, title) => {
    const run = service[method] as (...values: unknown[]) => Promise<unknown>
    await expect(run(...args)).resolves.toEqual([target, ...args])
    expect(latest().recent[0]).toMatchObject({ title, state: 'complete' })
  })

  it('reports progress only while a setup job runs and pauses it through the service', async () => {
    const notify = fakes.notify as (value: SetupProgress | null) => void
    const value: SetupProgress = { phase: 'scan', name: 'a', completed: 1, total: 2 }
    notify(value)
    let finish: (value: unknown) => void = () => undefined
    fakes.setup.prepare.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve
      })
    )
    const job = service.setupPrepare()
    const { id } = latest().current!
    expect(latest().current).toMatchObject({ canPause: true, state: 'running' })
    notify(null)
    notify(value)
    await service.pause(id)
    expect(fakes.setup.pause).toHaveBeenCalledTimes(1)
    expect(latest().current).toMatchObject({ state: 'pausing', progress: { kind: 'setup', value } })
    expect(() => service.setupInventory()).toThrow('Wait for the current database operation')
    finish({ paused: true })
    await job
    expect(latest().recent).toMatchObject([{ id, state: 'paused' }])
  })

  it('records a manifest cooldown as paused with advice', async () => {
    const result = {
      indexed: 0,
      failed: 1,
      paused: true,
      discoveryPending: true,
      rateLimitedUntil: Date.now() + 60_000
    }
    fakes.setup.syncBookManifests.mockResolvedValueOnce(result)
    await expect(service.setupBookManifests()).resolves.toEqual(result)
    expect(latest().recent[0]).toMatchObject({
      state: 'paused',
      message: expect.stringContaining('rate limiting')
    })
  })

  it('ignores setup progress while another kind of job runs', async () => {
    const notify = fakes.notify as (value: SetupProgress | null) => void
    const { path, hash } = writeManifest('HASH.torrent')
    await service.inventoryImport(writeInventory({ btih: hash, name: 'Release' }))
    const job = service.inventoryManifest(path)
    notify({ phase: 'scan', name: 'a', completed: 1, total: 2 })
    await job
    expect(latest().recent[0].progress).toBeUndefined()
  })

  it('records a failure with a bounded message and accepts the next job', async () => {
    fakes.setup.prepare.mockRejectedValueOnce(new Error('x'.repeat(600)))
    await expect(service.setupPrepare()).rejects.toThrow('x'.repeat(600))
    expect(latest().recent[0]).toMatchObject({ state: 'failed', message: 'x'.repeat(500) })
    fakes.setup.prepare.mockRejectedValueOnce('text')
    await expect(service.setupPrepare()).rejects.toBe('text')
    expect(latest().recent[0]).toMatchObject({ state: 'failed', message: 'This job could not finish.' })
    await expect(service.setupPrepare()).resolves.toEqual(['prepare'])
  })
})

describe('inventory jobs', () => {
  it('imports and searches an inventory with progress for both phases', async () => {
    const path = writeInventory({ btih: 'c'.repeat(40), name: 'Release C' })
    await expect(service.inventoryImport(path)).resolves.toEqual({ count: 1 })
    expect(service.inventoryCount()).toBe(1)
    expect(service.inventorySearch('release')).toMatchObject([{ name: 'Release C' }])
    expect(latest().recent[0]).toMatchObject({
      title: 'Import torrent inventory',
      state: 'complete',
      canPause: false,
      progress: { kind: 'inventory', phase: 'Saving releases', completed: 1, total: 1 }
    })
  })

  it('indexes a torrent named by its infohash or by one unique release', async () => {
    const byHash = writeManifest('HASH.torrent')
    await service.inventoryImport(writeInventory({ btih: byHash.hash, name: 'Release' }))
    await expect(service.inventoryManifest(byHash.path)).resolves.toEqual({ count: 1 })
    const byName = writeManifest('named.torrent')
    await expect(service.inventoryManifest(byName.path)).rejects.toThrow('Choose an infohash-named torrent')
    await service.inventoryImport(writeInventory({ btih: byName.hash, name: 'named.torrent' }))
    await expect(service.inventoryManifest(byName.path)).resolves.toEqual({ count: 1 })
    await service.inventoryImport(
      writeInventory(
        { btih: byName.hash, name: 'named.torrent' },
        { btih: 'd'.repeat(40), name: 'named.torrent' }
      )
    )
    await expect(service.inventoryManifest(byName.path)).rejects.toThrow('unique name in the inventory')
  })

  it('pauses a folder scan and resumes the same folder until it is complete', async () => {
    const result = { indexed: 1, files: 2, failed: 0, skipped: 0, paused: false }
    expect(() => service.inventoryResume()).toThrow('No paused scan available')
    vi.mocked(indexManifestDirectory).mockImplementationOnce(async (_db, _folder, onProgress, control) => {
      onProgress?.(result)
      await service.pause(latest().current!.id)
      return { ...result, paused: control!.pauseRequested }
    })
    await expect(service.inventoryFolder('/scans')).resolves.toMatchObject({ paused: true })
    expect(latest().recent[0]).toMatchObject({
      state: 'paused',
      progress: { kind: 'folder', value: { indexed: 1, paused: true } }
    })
    vi.mocked(indexManifestDirectory).mockResolvedValueOnce(result)
    await expect(service.inventoryResume()).resolves.toEqual(result)
    expect(vi.mocked(indexManifestDirectory).mock.calls.map(([, folder]) => folder)).toEqual([
      '/scans',
      '/scans'
    ])
    expect(latest().recent[0].state).toBe('complete')
    expect(() => service.inventoryResume()).toThrow('No paused scan available')
  })
})

describe('metadata import', () => {
  it('pauses an import and keeps it resumable', async () => {
    vi.mocked(importCatalogResumable).mockImplementationOnce(async (_db, _path, settings) => {
      await service.pause(latest().current!.id)
      return { status: settings!.signal!.aborted ? 'paused' : 'complete' } as never
    })
    await expect(service.catalogImport(writeRecords(), false)).resolves.toEqual({ status: 'paused' })
    expect(latest().recent[0].state).toBe('paused')
  })

  it('reports a changed file as a failed job without throwing', async () => {
    const path = writeRecords()
    await service.catalogImport(path, false)
    writeFileSync(path, '{"other":1}\n')
    await expect(service.catalogImport(path, false)).resolves.toEqual({ status: 'changed' })
    expect(latest().recent[0]).toMatchObject({
      state: 'failed',
      message: 'The file changed. Select the original file or restart the import.'
    })
  })

  it('hides internal details of an unreadable file', async () => {
    await expect(service.catalogImport(join(directory, 'missing.jsonl'), true)).rejects.toThrow(
      'Could not import this metadata file. Previously committed batches were kept.'
    )
    expect(latest().recent[0].state).toBe('failed')
  })
})

describe('metadata download', () => {
  const shard = {
    btih: 'e'.repeat(40),
    index: 2,
    name: 'a.json.gz',
    release: 'r',
    size: 10,
    source: '/s.torrent'
  }

  it('looks up a shard in the inventory', () => {
    vi.mocked(metadataShard).mockReturnValue(shard)
    expect(service.metadataShard(shard.btih, 2)).toBe(shard)
    expect(vi.mocked(metadataShard).mock.calls[0].slice(1)).toEqual([shard.btih, 2])
  })

  it.each([
    ['is gone', undefined],
    ['has another name', { ...shard, name: 'b.json.gz' }],
    ['has another size', { ...shard, size: 11 }],
    ['has another source', { ...shard, source: '/t.torrent' }]
  ])('refuses a shard that %s', async (_reason, indexed) => {
    vi.mocked(metadataShard).mockReturnValue(indexed)
    await expect(service.metadataDownload(shard)).rejects.toThrow('The indexed shard changed.')
    expect(downloadMetadataShard).not.toHaveBeenCalled()
  })

  it('downloads into the metadata folder with the current limits and reports percentages', async () => {
    vi.mocked(metadataShard).mockReturnValue({ ...shard })
    vi.mocked(downloadMetadataShard).mockImplementation(async (_shard, _root, signal, run) => {
      await run!('/manifest', '/stage', 2, signal)
      return { fileName: 'done.gz' }
    })
    vi.mocked(runAriaTorrent).mockImplementation(async (...args) => {
      args[6]?.onProgress?.({ percent: 55 } as never)
    })
    await expect(service.metadataDownload(shard)).resolves.toEqual({ fileName: 'done.gz' })
    const [current, root, signal, , transfer] = vi.mocked(downloadMetadataShard).mock.calls[0]
    expect([current, root, transfer]).toEqual([shard, join(directory, 'metadata'), { resume: true }])
    expect(vi.mocked(runAriaTorrent).mock.calls[0]).toEqual([
      '/manifest',
      '/stage',
      2,
      signal,
      false,
      options.settings,
      { longTransfer: true, resume: true, onProgress: expect.any(Function) }
    ])
    expect(latest().recent[0]).toMatchObject({
      state: 'complete',
      progress: { kind: 'transfer', percent: 55 }
    })
  })

  it('treats an interrupted download as paused and other errors as failures', async () => {
    vi.mocked(metadataShard).mockReturnValue(shard)
    vi.mocked(downloadMetadataShard).mockImplementationOnce(async (_shard, _root, signal) => {
      await service.pause(latest().current!.id)
      signal.throwIfAborted()
      return { fileName: 'unexpected' }
    })
    await expect(service.metadataDownload(shard)).resolves.toBeNull()
    expect(latest().recent[0].state).toBe('paused')
    vi.mocked(downloadMetadataShard).mockRejectedValueOnce(new Error('No space'))
    await expect(service.metadataDownload(shard)).rejects.toThrow('No space')
    expect(latest().recent[0]).toMatchObject({ state: 'failed', message: 'No space' })
  })
})

describe('shutdown', () => {
  it('pauses the running job, waits for it and closes the databases', async () => {
    let finish = (): void => undefined
    fakes.setup.prepare.mockReturnValue(
      new Promise((_resolve, reject) => {
        finish = () => reject(new Error('stopped'))
      })
    )
    const job = expect(service.setupPrepare()).rejects.toThrow('stopped')
    let done = false
    open = false
    const shutdown = service.shutdown().then(() => {
      done = true
    })
    await vi.waitFor(() => expect(fakes.setup.pause).toHaveBeenCalledTimes(1))
    expect(() => service.setupInventory()).toThrow(shuttingDown)
    expect(service.catalogCount()).toBe(0)
    expect(done).toBe(false)
    finish()
    await shutdown
    await job
    expect(fakes.downloads.stop).toHaveBeenCalledTimes(1)
    expect(() => service.catalogCount()).toThrow('not open')
    expect(() => service.inventoryCount()).toThrow('not open')
  })

  it('closes the databases even when downloads cannot stop cleanly', async () => {
    fakes.downloads.stop.mockRejectedValue(new Error('stuck'))
    open = false
    await expect(service.shutdown()).resolves.toBeUndefined()
    expect(() => service.catalogCount()).toThrow('not open')
  })
})
