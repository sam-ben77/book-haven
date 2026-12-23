// @vitest-environment node
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync
} from 'node:fs'
import { lstat, open, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { importInventory, openInventory, searchInventory } from '../../src/main/services/inventory'
import { generateLocalInventory } from '../../src/main/services/localInventory'
import { indexManifestDirectory } from '../../src/main/services/manifestBatch'
import { readLocalManifest } from '../../src/main/services/manifestIndex'
import { withSourceInput } from '../../src/main/services/sourceInputFile'
import { extractTarBook } from '../../src/main/services/tarBook'

// Pass-through wrappers let a test change a file at one exact point between two system calls.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    constants: { ...actual.constants },
    openSync: vi.fn(actual.openSync),
    readSync: vi.fn(actual.readSync)
  }
})
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, lstat: vi.fn(actual.lstat), open: vi.fn(actual.open) }
})

type AnyFunction = (...args: unknown[]) => unknown

function beforeCall(target: unknown, call: number, action: () => void): void {
  const mock = target as Mock<AnyFunction>
  const original = mock.getMockImplementation() as AnyFunction
  let calls = 0
  mock.mockImplementation((...args) => {
    if (++calls === call) action()
    return original(...args)
  })
}

function beforeHandleRead(call: number, action: () => void): void {
  const mock = open as unknown as Mock<AnyFunction>
  const original = mock.getMockImplementation() as AnyFunction
  mock.mockImplementation(async (...args) => {
    const handle = (await original(...args)) as FileHandle
    const read = handle.read.bind(handle) as AnyFunction
    let calls = 0
    return Object.assign(handle, {
      read: (...readArgs: unknown[]) => {
        if (++calls === call) action()
        return read(...readArgs)
      }
    })
  })
}

const INFO = `d6:lengthi3e4:name5:local12:piece lengthi16e6:pieces20:${'x'.repeat(20)}e`
const MANIFEST = `d4:info${INFO}e`
const HASH = createHash('sha1').update(INFO).digest('hex')
const INVENTORY = JSON.stringify([
  { btih: HASH, display_name: 'sample.torrent', group_name: 'books', is_metadata: false, data_size: 3 }
])
const signal = (): AbortSignal => new AbortController().signal
const flags = { O_NOFOLLOW: constants.O_NOFOLLOW, O_NONBLOCK: constants.O_NONBLOCK }

let root: string, path: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'book-haven-race-'))
  path = join(root, 'input')
})
afterEach(() => {
  for (const mock of [openSync, readSync, lstat, open]) vi.mocked(mock as AnyFunction).mockReset()
  Object.assign(constants, flags)
  rmSync(root, { recursive: true, force: true })
})

describe('inventory file changes', () => {
  it.each([
    ['before it is opened', openSync, () => appendFileSync(path, ' ')],
    ['by truncation while it is read', readSync, () => truncateSync(path, 0)],
    ['by growth while it is read', readSync, () => appendFileSync(path, ' ')]
  ])('rejects an inventory changed %s', (_label, call, change) => {
    const db = openInventory(':memory:')
    try {
      writeFileSync(path, INVENTORY)
      beforeCall(call, 1, change)
      expect(() => importInventory(db, path)).toThrow('changed while reading')
      expect(searchInventory(db, '')).toEqual([])
    } finally {
      db.close()
    }
  })
})

describe('manifest file changes', () => {
  it.each([
    ['before it is opened', openSync, () => appendFileSync(path, ' '), 'changed while opening'],
    ['by truncation while it is read', readSync, () => truncateSync(path, 0), 'changed while reading'],
    ['by growth while it is read', readSync, () => appendFileSync(path, ' '), 'changed while reading']
  ])('rejects a manifest changed %s', (_label, call, change, message) => {
    writeFileSync(path, MANIFEST)
    beforeCall(call, 1, change)
    expect(() => readLocalManifest(path)).toThrow(message)
  })

  it.each([
    [
      'replaced by a link before it is read',
      1,
      (file: string) => {
        renameSync(file, path)
        symlinkSync(path, file)
      }
    ],
    ['changed while it is indexed', 2, (file: string) => appendFileSync(file, ' ')]
  ])('does not checkpoint a manifest %s', async (_label, call, change) => {
    const directory = join(root, 'manifests')
    const file = join(directory, `${HASH}.torrent`)
    mkdirSync(directory)
    writeFileSync(file, MANIFEST)
    const db = openInventory(':memory:')
    try {
      db.prepare('INSERT INTO releases VALUES (?, ?, ?, ?, ?)').run(HASH, 'local', 'books', 0, 3)
      beforeCall(lstat, call, () => change(file))
      await expect(indexManifestDirectory(db, directory)).resolves.toEqual({
        indexed: 0,
        files: 0,
        failed: 1,
        skipped: 0,
        paused: false
      })
      expect(db.prepare('SELECT * FROM manifest_checkpoints_v6').all()).toEqual([])
    } finally {
      db.close()
    }
  })
})

describe('local inventory cache publication', () => {
  it('reports an unreadable cache entry and removes its staging directory', async () => {
    const source = join(root, 'selected')
    const cache = join(root, 'cache')
    mkdirSync(source)
    writeFileSync(join(source, 'a.torrent'), MANIFEST)
    const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' })
    const mock = lstat as unknown as Mock<AnyFunction>
    const original = mock.getMockImplementation() as AnyFunction
    mock.mockImplementation(async (...args) => {
      if (args[0] === join(cache, 'torrents.local.json')) throw denied
      return original(...args)
    })
    await expect(generateLocalInventory(source, cache, signal())).rejects.toBe(denied)
    expect(readdirSync(cache)).toEqual([])
  })
})

describe('TAR file changes', () => {
  it('rejects a TAR that is cut off after its size was checked', async () => {
    writeFileSync(path, Buffer.alloc(1024))
    beforeHandleRead(2, () => truncateSync(path, 0))
    await expect(extractTarBook(path, 'book.txt', join(root, 'out'), signal())).rejects.toThrow(
      'The TAR is truncated.'
    )
  })
})

describe('platforms without no-follow and non-blocking open flags', () => {
  beforeEach(() => {
    Object.assign(constants, { O_NOFOLLOW: undefined, O_NONBLOCK: undefined })
  })

  it('still reads inventories, manifests and metadata sources read-only', async () => {
    const db = openInventory(':memory:')
    try {
      writeFileSync(path, INVENTORY)
      expect(importInventory(db, path)).toBe(1)
      expect(vi.mocked(openSync)).toHaveBeenLastCalledWith(path, constants.O_RDONLY)
      writeFileSync(path, MANIFEST)
      expect(readLocalManifest(path).toString()).toBe(MANIFEST)
      expect(vi.mocked(openSync)).toHaveBeenLastCalledWith(path, constants.O_RDONLY)
      await expect(withSourceInput(path, 1024, signal(), async (file) => file.size)).resolves.toBe(
        readFileSync(path).length
      )
      expect(vi.mocked(open)).toHaveBeenLastCalledWith(path, constants.O_RDONLY)
    } finally {
      db.close()
    }
  })
})
