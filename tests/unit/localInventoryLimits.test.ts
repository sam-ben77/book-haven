// @vitest-environment node
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { opendir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateLocalInventory } from '../../src/main/services/localInventory'

// A small output limit keeps the size check testable without gigabytes of manifests.
const OUTPUT_LIMIT = 300
vi.mock('../../src/main/services/inventory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/services/inventory')>()),
  MAX_INVENTORY_BYTES: 300
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, opendir: vi.fn(actual.opendir) }
})

const info = (name: string): string =>
  `d6:lengthi3e4:name${name.length}:${name}12:piece lengthi16e6:pieces20:${'x'.repeat(20)}e`
const signal = (): AbortSignal => new AbortController().signal

let root: string, source: string, cache: string
const add = (file: string, name = file): void =>
  writeFileSync(join(source, `${file}.torrent`), `d4:info${info(name)}e`)
const listDirectory = (count: number, suffix: string): void => {
  const entries = async function* (): AsyncGenerator<{ name: string }> {
    for (let index = 0; index < count; index++) yield { name: `${index}${suffix}` }
  }
  vi.mocked(opendir).mockResolvedValueOnce(entries() as never)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'book-haven-local-limits-'))
  source = join(root, 'selected')
  cache = join(root, 'cache')
  mkdirSync(source)
})
afterEach(() => {
  vi.mocked(opendir).mockReset()
  rmSync(root, { recursive: true, force: true })
})

describe('local inventory limits', () => {
  it('requires a directory as its source', async () => {
    const file = join(root, 'file')
    writeFileSync(file, 'x')
    await expect(generateLocalInventory(file, cache, signal())).rejects.toThrow('Select a regular folder')
  })

  it.each([
    ['100,000 entries', 100_001, '.txt', 'too many entries'],
    ['20,000 manifests', 20_001, '.torrent', 'at most 20,000 torrent manifests']
  ])('rejects a folder with more than %s', async (_label, count, suffix, message) => {
    listDirectory(count, suffix)
    await expect(generateLocalInventory(source, cache, signal())).rejects.toThrow(message)
    expect(existsSync(cache)).toBe(false)
  })

  it('rejects an inventory above the output limit without publishing it', async () => {
    add('a')
    const { path } = await generateLocalInventory(source, cache, signal())
    const published = readFileSync(path)
    expect(published.length).toBeLessThanOrEqual(OUTPUT_LIMIT)
    add('b')
    add('c')
    await expect(generateLocalInventory(source, cache, signal())).rejects.toThrow('exceeds 64 MiB')
    expect(readFileSync(path)).toEqual(published)
  })

  it('stops when the selected folder is replaced during the scan', async () => {
    add('a')
    await expect(
      generateLocalInventory(source, cache, signal(), (scanned) => {
        if (scanned > 0) return
        renameSync(source, join(root, 'moved'))
        mkdirSync(source)
      })
    ).rejects.toThrow('changed during scanning')
    expect(existsSync(cache)).toBe(false)
  })

  it('skips a manifest that disappears during the scan', async () => {
    add('a')
    add('b')
    const result = await generateLocalInventory(source, cache, signal(), (scanned) => {
      if (scanned === 0) rmSync(join(source, 'a.torrent'))
    })
    expect(result).toMatchObject({ count: 1, skipped: 1, manifests: [{ path: join(source, 'b.torrent') }] })
  })

  it('does not repeat a .torrent suffix that the release name already has', async () => {
    add('a', 'release.torrent')
    const { path } = await generateLocalInventory(source, cache, signal())
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual([
      {
        btih: createHash('sha1').update(info('release.torrent')).digest('hex'),
        display_name: 'release.torrent',
        group_name: 'local',
        is_metadata: false,
        data_size: 3
      }
    ])
  })

  it('does not publish through a linked cache directory or over a non-file', async () => {
    add('a')
    const target = join(root, 'target')
    mkdirSync(target)
    symlinkSync(target, cache)
    await expect(generateLocalInventory(source, cache, signal())).rejects.toThrow('not a regular directory')
    expect(readdirSync(target)).toEqual([])

    mkdirSync(join(target, 'torrents.local.json'))
    await expect(generateLocalInventory(source, target, signal())).rejects.toThrow('not a regular file')
    expect(readdirSync(target)).toEqual(['torrents.local.json'])
  })
})
