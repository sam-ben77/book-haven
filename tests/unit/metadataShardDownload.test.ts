// @vitest-environment node
import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openInventory } from '../../src/main/services/inventory'
import { indexManifest } from '../../src/main/services/manifestIndex'
import {
  downloadMetadataShard,
  listMetadataShards,
  metadataShard,
  metadataShardFileName,
  metadataShardsForRelease
} from '../../src/main/services/metadataTransfer'

const contents = '{"id":"fixture"}\n'
let root: string
let db: Database.Database

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'book-haven-shard-'))
  db = openInventory(':memory:')
})
afterEach(() => {
  db.close()
  rmSync(root, { recursive: true, force: true })
})

function indexedShard(name: string): NonNullable<ReturnType<typeof metadataShard>> {
  const size = contents.length
  const info = `d6:lengthi${size}e4:name${name.length}:${name}12:piece lengthi16384e6:pieces20:${'p'.repeat(20)}e`
  const btih = createHash('sha1').update(info).digest('hex')
  const source = join(root, 'source.torrent')
  writeFileSync(source, `d4:info${info}e`)
  db.prepare("INSERT INTO releases VALUES (?, 'fixture', 'test', 1, ?)").run(btih, size)
  indexManifest(db, btih, source)
  return metadataShard(db, btih, 1, true)!
}
const signal = (): AbortSignal => new AbortController().signal
const runner = () =>
  vi.fn(async (_manifest: string, stage: string) => writeFileSync(join(stage, 'payload'), contents))

describe('metadata shard download', () => {
  it('offers no shards before any manifest is indexed', () => {
    expect(listMetadataShards(db, '')).toEqual([])
    expect(metadataShardsForRelease(db, 'a'.repeat(40))).toEqual([])
    expect(metadataShard(db, 'a'.repeat(40), 1)).toBeUndefined()
  })

  it('publishes an uncompressed shard under its release and index', async () => {
    const shard = indexedShard('aarecords__0.jsonl')
    const { fileName } = await downloadMetadataShard(shard, join(root, 'cache'), signal(), runner())
    expect(fileName).toBe(`${shard.btih}-1.jsonl`)
    expect(readFileSync(join(root, 'cache', fileName), 'utf8')).toBe(contents)
  })

  it('asks for re-indexing when the torrent file is gone or replaced', async () => {
    const shard = indexedShard('aarecords__0.jsonl')
    const run = runner()
    rmSync(shard.source)
    await expect(downloadMetadataShard(shard, root, signal(), run)).rejects.toThrow('Re-index the local')
    mkdirSync(shard.source)
    await expect(downloadMetadataShard(shard, root, signal(), run)).rejects.toThrow('Re-index the local')
    expect(run).not.toHaveBeenCalled()
  })

  it('refuses a table part that no importer supports', async () => {
    const shard = indexedShard('allthethings.annas_archive_meta__aacid__zlib3_files.00001.dat.gz')
    const run = runner()
    await expect(downloadMetadataShard(shard, root, signal(), run)).rejects.toThrow('not a supported import')
    expect(run).not.toHaveBeenCalled()
  })

  it('does not write through a linked cache folder', async () => {
    const shard = indexedShard('aarecords__0.jsonl')
    const target = join(root, 'elsewhere')
    mkdirSync(target)
    symlinkSync(target, join(root, 'cache'), 'junction')
    const run = runner()
    await expect(downloadMetadataShard(shard, join(root, 'cache'), signal(), run)).rejects.toThrow(
      'not a regular directory'
    )
    expect(run).not.toHaveBeenCalled()
  })

  it('recovers a published shard after an interruption without transferring it again', async () => {
    const shard = indexedShard('aarecords__0.jsonl')
    const run = runner()
    const output = join(root, metadataShardFileName(shard))
    const interrupted = async (): Promise<void> => {
      throw new Error('interrupted')
    }
    await expect(
      downloadMetadataShard(shard, root, signal(), run, { resume: true, onPublished: interrupted })
    ).rejects.toThrow('interrupted')
    expect(existsSync(output)).toBe(true)
    const onPublished = vi.fn(async () => undefined)
    await downloadMetadataShard(shard, root, signal(), run, { resume: true, onPublished })
    expect(onPublished).toHaveBeenCalledExactlyOnceWith(output)
    expect(run).toHaveBeenCalledTimes(1)
    expect(existsSync(join(root, '.partial'))).toBe(false)
  })
})
